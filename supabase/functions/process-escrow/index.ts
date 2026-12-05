// supabase/functions/process-escrow/index.ts
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

/**
 * Errors safe to show the buyer as-is (validation / business rules).
 * Anything else is an internal failure and the client only gets a generic
 * message — the detail stays in the server logs (L5).
 */
class UserError extends Error {}

/**
 * Atomic escrow hold (ChatGPT audit: non-atomic money moves). Debits the
 * wallet, inserts the escrow_hold row and claims the product SOLD in one
 * database transaction (see supabase_notes/create-escrow-hold.sql). A
 * failure throws before any money moves — there is no partial state to
 * refund, so the old H16 manual-refund path is gone. Known business
 * errors from the RPC (insufficient funds, already sold) surface as
 * UserError so the buyer sees the same message as before; anything else
 * is an internal failure.
 */
async function createEscrowHold(args: {
  walletId: string;
  userId: string;
  productId: string;
  sellerId: string;
  totalCharge: number;
  itemPrice: number;
  buyerFee: number;
  sellerFee: number;
  platformRevenue: number;
  platformFeePercent: number;
  isPromo: boolean | null;
  wasNegotiated: boolean;
  title: string;
  reference: string;
}): Promise<{ escrow_id: string; reference: string; duplicate: boolean }> {
  const { data, error } = await supabase.rpc('create_escrow_hold', {
    p_wallet_id: args.walletId,
    p_user_id: args.userId,
    p_product_id: args.productId,
    p_seller_id: args.sellerId,
    p_total_charge: args.totalCharge,
    p_item_price: args.itemPrice,
    p_buyer_fee: args.buyerFee,
    p_seller_fee: args.sellerFee,
    p_platform_revenue: args.platformRevenue,
    p_platform_fee_percent: args.platformFeePercent,
    p_is_promo: args.isPromo,
    p_was_negotiated: args.wasNegotiated,
    p_title: args.title,
    p_reference: args.reference,
  });
  if (error || !data) {
    const msg = error?.message || 'Failed to create escrow hold';
    const BUSINESS_ERRORS = [
      'Insufficient verified funds',
      'This item has already been sold',
      'Product not found',
      'Wallet not found',
      'You cannot purchase your own item',
    ];
    if (BUSINESS_ERRORS.some((m) => msg.includes(m))) throw new UserError(msg);
    throw new Error(msg);
  }
  return data as { escrow_id: string; reference: string; duplicate: boolean };
}

/** Asks manage-pin to verify the PIN, so the check can't be skipped (H15). */
async function verifyPin(authHeader: string, pin: string) {
  const res = await fetch(`${supabaseUrl}/functions/v1/manage-pin`, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'verify', pin }),
    signal: AbortSignal.timeout(15000),
  });
  // Reject on a non-2xx AND on a 200 that still carries an error (never trust
  // the status alone for a money decision): a wrong PIN must never pass.
  // manage-pin answers a correct PIN with { success: true, isValid: true }.
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.error || body?.isValid !== true) {
    throw new UserError(body?.error || 'Incorrect PIN');
  }
}

type InstitutionSettings = {
  university_id: string | null;
  platform_fee_percentage: number | string | null;
  is_launch_promo_active: boolean | null;
};

/**
 * Per-institution platform settings, with the global platform_settings row
 * (id = 1) as fallback. Mirrors src/lib/institutionSettings.ts (edge
 * functions cannot import from src/) — keep the copies in sync. The
 * listing's university_id is UPPERCASED in the DB; the slug is normalized
 * to lowercase. A failed institution lookup falls through to the global
 * row; a failed GLOBAL lookup throws, and an absent global row returns
 * null so the caller can fail closed exactly like the old direct fetch.
 */
async function resolveInstitutionSettings(
  universityId: string | null | undefined
): Promise<InstitutionSettings | null> {
  const slug = String(universityId ?? '').trim().toLowerCase();
  if (slug) {
    const { data } = await supabase
      .from('institution_settings')
      .select('university_id, platform_fee_percentage, is_launch_promo_active')
      .eq('university_id', slug)
      .maybeSingle();
    if (data) {
      return {
        university_id: data.university_id,
        platform_fee_percentage: data.platform_fee_percentage ?? null,
        is_launch_promo_active: data.is_launch_promo_active ?? null,
      };
    }
  }
  const { data: globalSettings, error: globalError } = await supabase
    .from('platform_settings')
    .select('platform_fee_percentage, is_launch_promo_active')
    .eq('id', 1)
    .maybeSingle();
  if (globalError) throw globalError;
  if (!globalSettings) return null;
  return {
    university_id: null,
    platform_fee_percentage: globalSettings.platform_fee_percentage ?? null,
    is_launch_promo_active: globalSettings.is_launch_promo_active ?? null,
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization')!;
    if (!authHeader) throw new UserError('Missing Authorization header');

    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new UserError('Unauthorized access');

    const body = await req.json();
    const productId = body.productId;
    const rawOffer = body.offerPrice;
    const offerPrice = rawOffer === undefined || rawOffer === null || rawOffer === ''
      ? null
      : Number(rawOffer);
    // H15: the wallet PIN is checked on the server for every spend, not
    // just withdrawals. Old app versions without a PIN get 'PIN required'.
    const pin = String(body.pin ?? '');
    if (!pin) throw new UserError('PIN required');
    if (!productId) throw new UserError('Product ID is missing');
    if (offerPrice !== null && (!Number.isFinite(offerPrice) || offerPrice <= 0)) {
      throw new UserError('Enter a valid offer price');
    }

    // 1. Fetch Product
    const { data: product, error: productError } = await supabase.from('products').select('*').eq('id', productId).single();
    if (productError) {
      console.error('[process-escrow] product lookup failed:', productError.message);
      throw new UserError('Product not found');
    }
    if (!product) throw new UserError('Product not found');
    if (product.status === 'SOLD') throw new UserError('This item has already been sold');
    if (product.seller_id === user.id) throw new UserError('You cannot purchase your own item');

    // 2. Determine Final Item Price (Base Price vs Negotiated Offer)
    const basePrice = Number(product.base_price || 0);
    if (!Number.isFinite(basePrice) || basePrice <= 0) {
      throw new UserError('This item cannot be bought through escrow');
    }
    let itemPrice = basePrice;

    if (offerPrice !== null) {
        const lastPrice = Number(product.last_price || 0);
        if (lastPrice === 0) throw new UserError('This item is not open to negotiation');
        if (offerPrice < lastPrice) throw new UserError(`Offer is below the seller's minimum price of ₦${lastPrice}`);
        if (offerPrice > basePrice) throw new UserError(`Offer cannot exceed the base price`);
        itemPrice = offerPrice; // Valid offer accepted!
    }

    // Price bait-and-switch (ChatGPT audit): the buyer saw a price when
    // they tapped pay. If the seller changed the price since, refuse here —
    // before the PIN check, the debit or the escrow row. expectedPrice is
    // the item price the buy page displayed (agreed offer, or base price).
    // H-05 / B-L3: expectedPrice is REQUIRED server-side — an absent or
    // non-finite value is rejected with 400. Old app builds that do not
    // send it can no longer check out; the current client sends it on
    // both the online and wallet paths.
    if (body.expectedPrice == null) {
      throw new UserError('The price of this item could not be confirmed. Please go back and try again.');
    }
    const expectedPrice = Number(body.expectedPrice);
    if (!Number.isFinite(expectedPrice)) {
      throw new UserError('The price of this item could not be confirmed. Please go back and try again.');
    }
    if (expectedPrice !== itemPrice) {
      throw new UserError('The price of this item changed. Please go back and check the new price before paying.');
    }

    // 3. Fetch Platform Settings & Calculate Math (No Splitting)
    // Fee % comes from the LISTING's institution (global row as fallback).
    let settings: InstitutionSettings;
    try {
      const resolved = await resolveInstitutionSettings(product.university_id);
      if (!resolved) throw new Error('Global platform settings row (id = 1) not found');
      settings = resolved;
    } catch (settingsError: any) {
      console.error('[process-escrow] settings lookup failed:', settingsError?.message);
      throw new UserError('Could not load platform settings. Please try again.');
    }

    let buyerFee = 0;
    let sellerFee = 0;
    let platformRevenue = 0;
    // Hoisted so the snapshot below can record the rate itself, not
    // just the amounts it produced (audit: which % applied to this deal).
    let platformFeePercent = 0;

    if (!settings.is_launch_promo_active) {
        platformFeePercent = Number(settings.platform_fee_percentage) || 0;

        // Full percentage applied to BOTH sides separately, exactly as discussed
        buyerFee = Math.floor(itemPrice * (platformFeePercent / 100));
        sellerFee = Math.floor(itemPrice * (platformFeePercent / 100));
        platformRevenue = buyerFee + sellerFee;
    }

    let totalCharge = itemPrice + buyerFee;

    // 4. PIN is verified HERE on the server, before any money moves.
    await verifyPin(authHeader, pin);

    // H-07: the amounts above were computed from the product read taken
    // BEFORE the (seconds-long) manage-pin call, so they are stale by
    // construction — the seller could have repriced in between. Re-read
    // the product now and recompute every amount from the fresh row, and
    // re-check the price the buyer was shown against it. The RPC-side
    // re-derivation under the product lock belongs to the RPC fix (another
    // worker); this function's part is never charging from a stale read.
    const { data: freshProduct, error: freshProductError } = await supabase.from('products').select('*').eq('id', productId).single();
    if (freshProductError || !freshProduct) {
      console.error('[process-escrow] fresh product lookup failed:', freshProductError?.message);
      throw new UserError('Product not found');
    }
    if (freshProduct.status === 'SOLD') throw new UserError('This item has already been sold');
    if (freshProduct.seller_id === user.id) throw new UserError('You cannot purchase your own item');
    const freshBasePrice = Number(freshProduct.base_price || 0);
    if (!Number.isFinite(freshBasePrice) || freshBasePrice <= 0) {
      throw new UserError('This item cannot be bought through escrow');
    }
    itemPrice = freshBasePrice;
    if (offerPrice !== null) {
      const freshLastPrice = Number(freshProduct.last_price || 0);
      if (freshLastPrice === 0) throw new UserError('This item is not open to negotiation');
      if (offerPrice < freshLastPrice) throw new UserError(`Offer is below the seller's minimum price of ₦${freshLastPrice}`);
      if (offerPrice > freshBasePrice) throw new UserError('Offer cannot exceed the base price');
      itemPrice = offerPrice;
    }
    if (expectedPrice !== itemPrice) {
      throw new UserError('The price of this item changed. Please go back and check the new price before paying.');
    }
    try {
      const freshSettings = await resolveInstitutionSettings(freshProduct.university_id);
      if (!freshSettings) throw new Error('Global platform settings row (id = 1) not found');
      settings = freshSettings;
    } catch (settingsError: any) {
      console.error('[process-escrow] settings lookup failed:', settingsError?.message);
      throw new UserError('Could not load platform settings. Please try again.');
    }
    buyerFee = 0;
    sellerFee = 0;
    platformRevenue = 0;
    platformFeePercent = 0;
    if (!settings.is_launch_promo_active) {
      platformFeePercent = Number(settings.platform_fee_percentage) || 0;
      buyerFee = Math.floor(itemPrice * (platformFeePercent / 100));
      sellerFee = Math.floor(itemPrice * (platformFeePercent / 100));
      platformRevenue = buyerFee + sellerFee;
    }
    totalCharge = itemPrice + buyerFee;

    // 5. Fetch Wallet & Verify Total Balance (pre-check only — the RPC
    //    re-checks the balance under the wallet row lock, which is the
    //    authoritative check).
    const { data: wallet, error: walletError } = await supabase.from('wallets').select('*').eq('user_id', user.id).single();
    if (walletError) {
      console.error('[process-escrow] wallet lookup failed:', walletError.message);
      throw new UserError('Wallet not found');
    }
    if (!wallet) throw new UserError('Wallet not found');

    if (Number(wallet.balance) < totalCharge) {
        throw new UserError(`Insufficient funds. You need ₦${totalCharge.toLocaleString()} to cover the item and escrow fee.`);
    }

    // 6. Atomic hold (ChatGPT audit: non-atomic money moves). The debit,
    //    the escrow_hold row and the SOLD claim now happen in ONE database
    //    transaction inside create_escrow_hold — either all three happen
    //    or none do, so a timeout can no longer leave money taken with no
    //    hold row. The reference is the idempotency key: a retried call
    //    with the same reference returns the existing hold instead of
    //    charging twice.
    // L10: the reference must not be guessable — it used to be built from
    // Date.now(), so anyone who knew roughly when a payment happened could
    // enumerate references. The suffix is now 32 random hex chars
    // (crypto.randomUUID, 122 bits); the ESC- prefix stays.
    const orderRef = `ESC-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
    try {
      await createEscrowHold({
        walletId: wallet.id,
        userId: user.id,
        productId: product.id,
        sellerId: product.seller_id,
        totalCharge,
        itemPrice,
        buyerFee,
        sellerFee,
        platformRevenue,
        platformFeePercent,
        isPromo: settings.is_launch_promo_active ?? null,
        wasNegotiated: offerPrice !== null,
        title: `Escrow Hold: ${freshProduct.title}`,
        reference: orderRef,
      });
    } catch (holdError: any) {
      // M-06: a retried call after a lost first response mints a fresh
      // reference, so the RPC sees the product already SOLD and reports
      // failure — even though THIS buyer bought it. When the hold fails
      // with "already sold", look up whether a pending hold for this
      // buyer + product already exists and return THAT reference instead
      // of an error, so the buyer learns their original order.
      const holdMsg = String(holdError?.message ?? '');
      if (holdMsg.includes('already been sold') || holdMsg.includes('already sold')) {
        const { data: existingHold } = await supabase
          .from('transactions')
          .select('reference, metadata')
          .eq('user_id', user.id)
          .eq('product_id', product.id)
          .eq('type', 'escrow_hold')
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (existingHold?.reference) {
          const em = existingHold.metadata ?? {};
          const existingItemPrice = Number(em.item_price ?? itemPrice);
          const existingBuyerFee = Number(em.buyer_fee_paid ?? buyerFee);
          const existingSellerFee = Number(em.seller_fee_owed ?? sellerFee);
          return new Response(JSON.stringify({
            success: true,
            reference: existingHold.reference,
            duplicate: true,
            total_charge: existingItemPrice + existingBuyerFee,
            item_price: existingItemPrice,
            buyer_fee: existingBuyerFee,
            seller_net: existingItemPrice - existingSellerFee,
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200
          });
        }
      }
      throw holdError;
    }

    // H-06: return the server-computed amounts so the success screen
    // renders what was actually charged — never a local fallback from a
    // possibly stale product the client loaded.
    const sellerNet = itemPrice - sellerFee;
    return new Response(JSON.stringify({
      success: true,
      reference: orderRef,
      total_charge: totalCharge,
      item_price: itemPrice,
      buyer_fee: buyerFee,
      seller_net: sellerNet,
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200
    });

  } catch (error: any) {
    console.error('Escrow Error:', error);
    if (error instanceof UserError) {
      return new Response(JSON.stringify({ error: error.message }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400
      });
    }
    return new Response(JSON.stringify({ error: 'Something went wrong. Please try again.' }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400
    });
  }
});
