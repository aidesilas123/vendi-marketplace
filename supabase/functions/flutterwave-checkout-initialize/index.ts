// supabase/functions/flutterwave-checkout-initialize/index.ts
//
// Prepares a Flutterwave checkout payment for an escrow order (the direct
// model: the buyer pays Flutterwave online, the webhook + reconcile create
// the escrow). The wallet is never touched here - the money comes from
// Flutterwave, not the buyer's Vendi balance.
//
// This function does NOT call Flutterwave. It only quotes the payment and
// creates the PENDING checkout row (the reconcile anchor). The Flutterwave
// Inline JS opens the modal in the app and collects the payment itself,
// using the tx_ref and amount returned here. (If this function also created
// the payment, Flutterwave would reject the Inline init as a duplicate
// reference.)
//
// Flow: validate product + offer + platform fee (same math as process-escrow)
// → compute the Flutterwave gateway fee (2% of the total, plus 7.5% VAT on
// the fee, both rounded up) → insert a PENDING checkout row (type 'debit',
// status 'pending') → return the tx_ref, the totals and the buyer's name +
// email for the Inline modal.
//
// The checkout row is the single record the webhook and the reconcile use to
// find this payment again. Its status moves pending → 'successful' (escrow
// created) or 'failed' (refunded / cancelled) exactly once, by the reconcile
// function only.
//
// No Flutterwave env vars are needed here. The public key is a public
// client credential and lives in the app as NEXT_PUBLIC_FLUTTERWAVE_PUBLIC_KEY.
// The SECRET key stays only in Supabase secrets (webhook + reconcile).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

type InstitutionSettings = {
  university_id: string | null;
  platform_fee_percentage: number | string | null;
  is_launch_promo_active: boolean | null;
};

/**
 * Per-institution platform settings, with the global platform_settings row
 * (id = 1) as fallback. Mirrors src/lib/institutionSettings.ts (edge
 * functions cannot import from src/) - keep the copies in sync. The
 * listing's university_id is UPPERCASED in the DB; the slug is normalized
 * to lowercase. A failed institution lookup falls through to the global
 * row; a failed GLOBAL lookup throws, and an absent global row returns
 * null so the caller can fail closed exactly like the old direct fetch.
 */
async function resolveInstitutionSettings(
  supabase: any,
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
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    const authHeader = req.headers.get('Authorization')!;
    if (!authHeader) throw new Error('Missing Authorization header');

    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    // M-21: fail-closed per-user rate limit (20/hour). A limiter outage
    // is a 503, never an open door - each call can create a payable row
    // and a Flutterwave verify call downstream.
    let rlAllowed: boolean;
    try {
      const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
        p_user_id: user.id,
        p_fn: 'flutterwave-checkout-initialize',
        p_limit: 20,
        p_window_minutes: 60,
      });
      if (rlError) throw rlError;
      rlAllowed = rlData === true;
    } catch (e) {
      console.error('[flutterwave-checkout-initialize] rate-limit check failed:', e);
      return new Response(JSON.stringify({ error: 'Checkout is temporarily unavailable. Please try again shortly.' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 503,
      });
    }
    if (!rlAllowed) {
      return new Response(JSON.stringify({ error: 'Too many checkout attempts. Please try again later.' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 429,
      });
    }

    const body = await req.json();
    const productId = body.productId;
    const offerPrice = body.offerPrice ? Number(body.offerPrice) : null;
    if (!productId) throw new Error('Product ID is missing');

    // 1. Fetch product (same guards as process-escrow). Only a live listing
    // can be checked out - DRAFT, PENDING_REVIEW and REJECTED are rejected
    // here, not just SOLD.
    const { data: product, error: productError } = await supabase.from('products').select('*').eq('id', productId).single();
    if (productError) throw new Error(`Database Error (Product): ${productError.message}`);
    if (!product) throw new Error('Product not found');
    if (product.status !== 'ACTIVE' && product.status !== 'APPROVED') throw new Error('This item is not available for purchase');
    if (product.seller_id === user.id) throw new Error('You cannot purchase your own item');

    // 2. Final item price (base price vs negotiated offer)
    const basePrice = Number(product.base_price || 0);
    if (!Number.isFinite(basePrice) || basePrice <= 0) throw new Error('Invalid item price');
    let itemPrice = basePrice;
    if (offerPrice) {
      const lastPrice = Number(product.last_price || 0);
      if (lastPrice === 0) throw new Error('This item is not open to negotiation');
      if (offerPrice < lastPrice) throw new Error(`Offer is below the seller's minimum price of ₦${lastPrice}`);
      if (offerPrice > basePrice) throw new Error('Offer cannot exceed the base price');
      itemPrice = offerPrice;
    }

    // Price bait-and-switch (ChatGPT audit): the buyer saw a price when
    // they tapped pay. If the seller changed the price since, refuse here -
    // before any charge or checkout row is created. expectedPrice is the
    // item price the buy page displayed (agreed offer, or base price).
    // H-05 / B-L3: expectedPrice is REQUIRED server-side - an absent or
    // non-finite value is rejected with 400. Old app builds that do not
    // send it can no longer check out; the current client sends it on
    // both the online and wallet paths.
    if (body.expectedPrice == null) {
      throw new Error('The price of this item could not be confirmed. Please go back and try again.');
    }
    const expectedPrice = Number(body.expectedPrice);
    if (!Number.isFinite(expectedPrice)) {
      throw new Error('The price of this item could not be confirmed. Please go back and try again.');
    }
    if (expectedPrice !== itemPrice) {
      throw new Error('The price of this item changed. Please go back and check the new price before paying.');
    }

    // 3. Platform settings & fee math (same as process-escrow)
    // Fee % comes from the LISTING's institution (global row as fallback).
    const settings = await resolveInstitutionSettings(supabase, product.university_id);
    if (!settings) throw new Error('Failed to load platform settings: global row not found');

    let buyerFee = 0;
    let sellerFee = 0;
    let platformRevenue = 0;
    // Hoisted so the snapshot below can record the rate itself, not
    // just the amounts it produced (audit: which % applied to this deal).
    let platformFeePercent = 0;
    if (!settings.is_launch_promo_active) {
      platformFeePercent = Number(settings.platform_fee_percentage) || 0;
      buyerFee = Math.floor(itemPrice * (platformFeePercent / 100));
      sellerFee = Math.floor(itemPrice * (platformFeePercent / 100));
      platformRevenue = buyerFee + sellerFee;
    }
    const totalCharge = itemPrice + buyerFee;

    // 4. Flutterwave gateway fee: 2% of the total (1.4% transaction fee +
    // 0.6% platform fee), rounded UP so the collected amount always covers
    // it, plus 7.5% VAT charged ON the fee, also rounded up. The buyer pays
    // total + fee + VAT; the escrow amounts (item price, seller net) stay
    // exact. Example: ₦10,000 item → ₦200 fee + ₦15 VAT = ₦215 on top.
    const gatewayFee = Math.ceil(totalCharge * 0.02);
    const gatewayVat = Math.ceil(gatewayFee * 0.075);
    const gatewayTotal = totalCharge + gatewayFee + gatewayVat;

    // 5. The buyer's wallet must exist (the buy page creates it on first
    // checkout). Its id anchors the checkout row; the balance is NOT debited.
    const { data: wallet, error: walletError } = await supabase.from('wallets').select('id').eq('user_id', user.id).maybeSingle();
    if (walletError) throw new Error(`Database Error (Wallet): ${walletError.message}`);
    if (!wallet) throw new Error('Wallet not found. Open your wallet once, then try again.');

    // 6. Buyer name + email for the Flutterwave checkout modal
    const { data: buyerProfile } = await supabase.from('users').select('full_name').eq('id', user.id).maybeSingle();
    const customerName =
      buyerProfile?.full_name || (user.user_metadata as any)?.full_name || 'Vendi Buyer';
    const customerEmail = user.email;
    if (!customerEmail) throw new Error('Your account has no email address. Add one, then try again.');

    // M-21 / N-L2 - pending-row resume + expiry, mirroring fee-initialize.
    // A still-pending checkout row for this buyer + product is returned
    // instead of starting a second one: two rapid taps (or a retried
    // initialize after a dropped response) must never create two payable
    // rows for the same order. The client sends one UUID per checkout
    // attempt (clientAttemptId) and reuses it across retries; a row
    // carrying that key is the same attempt, so it is resumed first.
    // A pending row older than CHECKOUT_PENDING_TTL_MS never started (the
    // buyer never opened the modal, or closed it without paying) - it is
    // closed as 'failed' when a new initialize for the same user+product
    // arrives, so orphaned PENDING rows cannot pile up forever. A payment
    // that lands late on a failed row is still refunded by the reconcile's
    // late-payment path - closing the row never keeps the money.
    // HIGH 2: the close stamps failure_reason 'stale_pending' into the
    // row's metadata (merged, never wiping the snapshot). A bare
    // status-only close used to leave the reconcile with no reason to
    // recognise, so a late payment on the row returned {failed, already}
    // - terminal for the webhook - and the money stranded with
    // Flutterwave. 'stale_pending' is one of the reasons the reconcile's
    // late-payment path now honours for ANY close reason.
    const CHECKOUT_PENDING_TTL_MS = 30 * 60 * 1000;
    const clientAttemptId = typeof body.clientAttemptId === 'string' && body.clientAttemptId.trim()
      ? body.clientAttemptId.trim().slice(0, 64)
      : null;
    const pendingCutoff = new Date(Date.now() - CHECKOUT_PENDING_TTL_MS).toISOString();
    // Close stale pending rows for this buyer + product first. A bulk
    // update cannot merge a value into each row's metadata, so the stale
    // rows are read first and closed one by one with the reason merged
    // into their existing metadata.
    const { data: staleRows } = await supabase
      .from('transactions')
      .select('id, metadata')
      .eq('user_id', user.id)
      .eq('product_id', product.id)
      .eq('type', 'debit')
      .eq('status', 'pending')
      .eq('metadata->>provider', 'flutterwave')
      .lt('created_at', pendingCutoff);
    for (const stale of staleRows ?? []) {
      const staleMeta = stale.metadata ?? {};
      await supabase
        .from('transactions')
        .update({ status: 'failed', metadata: { ...staleMeta, failure_reason: 'stale_pending' } })
        .eq('id', stale.id)
        .eq('status', 'pending');
    }
    let pendingQuery = supabase
      .from('transactions')
      .select('id, reference, created_at, metadata')
      .eq('user_id', user.id)
      .eq('product_id', product.id)
      .eq('type', 'debit')
      .eq('status', 'pending')
      .eq('metadata->>provider', 'flutterwave')
      .order('created_at', { ascending: false })
      .limit(1);
    if (clientAttemptId) {
      pendingQuery = pendingQuery.eq('metadata->>client_attempt_id', clientAttemptId);
    }
    const { data: pendingRow } = await pendingQuery.maybeSingle();
    if (pendingRow) {
      const pm = pendingRow.metadata ?? {};
      // MEDIUM: never silently resume a stale price. The seller may have
      // changed the price (or the platform fee may have changed) since
      // this row was created, and the amounts in its metadata are the
      // amounts the buyer would be charged. Compare the row's snapshot
      // against the freshly computed price and fees; if anything differs,
      // close the old row with failure_reason 'stale_price' - a reason
      // the reconcile's late-payment path honours, so a payment that
      // lands late on it is still refunded - and fall through to create
      // a new row at the current price instead of resuming.
      const priceChanged =
        Number(pm.item_price ?? NaN) !== itemPrice ||
        Number(pm.buyer_fee_paid ?? NaN) !== buyerFee ||
        Number(pm.gateway_fee ?? NaN) !== gatewayFee ||
        Number(pm.gateway_vat ?? NaN) !== gatewayVat ||
        Number(pm.gateway_total ?? NaN) !== gatewayTotal;
      if (priceChanged) {
        console.log('Checkout price changed since pending row', pendingRow.reference, ': closing it and starting a new row');
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...pm, failure_reason: 'stale_price' } })
          .eq('id', pendingRow.id)
          .eq('status', 'pending');
      } else {
        return new Response(JSON.stringify({
          success: true,
          resumed: true,
          paymentReference: pendingRow.reference,
          gatewayTotal: Number(pm.gateway_total ?? 0),
          gatewayFee: Number(pm.gateway_fee ?? 0),
          gatewayVat: Number(pm.gateway_vat ?? 0),
          customerName,
          customerEmail,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          status: 200,
        });
      }
    }

    // 7. Unique transaction reference. Flutterwave rejects a tx_ref it has
    // seen before, so this is generated fresh on every attempt with a full
    // UUID (122 bits of entropy). The Inline modal collects the payment
    // with this tx_ref.
    const paymentReference =
      `FLW-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;

    // 8. Pending checkout row - the reconcile anchor. Status 'pending' is the
    // gate: it moves to 'successful' (escrow created) or 'failed' (refunded /
    // cancelled) exactly once, by the reconcile function only.
    const { error: rowError } = await supabase.from('transactions').insert({
      wallet_id: wallet.id,
      user_id: user.id,
      product_id: product.id,
      seller_id: product.seller_id,
      amount: -gatewayTotal,
      type: 'debit',
      status: 'pending',
      title: `Flutterwave Checkout: ${product.title}`,
      reference: paymentReference,
      metadata: {
        item_price: itemPrice,
        buyer_fee_paid: buyerFee,
        seller_fee_owed: sellerFee,
        platform_revenue: platformRevenue,
        platform_fee_percentage: platformFeePercent,
        is_promo: settings.is_launch_promo_active,
        was_negotiated: !!offerPrice,
        provider: 'flutterwave',
        gateway_fee: gatewayFee,
        gateway_vat: gatewayVat,
        gateway_total: gatewayTotal,
        payment_reference: paymentReference,
        flutterwave_transaction_id: null,
        escrow_created: false,
        ...(clientAttemptId ? { client_attempt_id: clientAttemptId } : {}),
      },
    });
    if (rowError) throw new Error(`Failed to record checkout: ${rowError.message}`);

    // 9. Return the details the Inline modal needs. The app opens
    // FlutterwaveCheckout with these values (plus the public key from its
    // own env). The modal collects the payment; the reconcile verifies it.
    return new Response(JSON.stringify({
      success: true,
      paymentReference,
      gatewayTotal,
      gatewayFee,
      gatewayVat,
      customerName,
      customerEmail,
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200,
    });
  } catch (error: any) {
    console.error('Flutterwave checkout initialize error:', error);
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 400,
    });
  }
});
