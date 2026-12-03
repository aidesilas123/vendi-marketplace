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
    // Absent on old app versions, so it is only checked when sent.
    const expectedPrice = body.expectedPrice != null ? Number(body.expectedPrice) : null;
    if (expectedPrice !== null && Number.isFinite(expectedPrice) && expectedPrice !== itemPrice) {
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

    const totalCharge = itemPrice + buyerFee;

    // 4. PIN is verified HERE on the server, before any money moves.
    await verifyPin(authHeader, pin);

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
      title: `Escrow Hold: ${product.title}`,
      reference: orderRef,
    });

    // Return reference key exactly as the frontend expects it
    return new Response(JSON.stringify({ success: true, reference: orderRef }), {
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
