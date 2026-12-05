// supabase/functions/monnify-checkout-initialize/index.ts
//
// Prepares a Monnify checkout payment for an escrow order (the direct model:
// the buyer pays Monnify online, the webhook + reconcile create the escrow).
// The wallet is never touched here — the money comes from Monnify, not the
// buyer's Vendi balance.
//
// This function does NOT call Monnify. It only quotes the payment and
// creates the PENDING checkout row (the reconcile anchor). The Monnify
// Web Checkout SDK opens the modal in the app and initializes the payment
// itself, using the reference and amount returned here. (If this function
// also initialized the transaction, Monnify would reject the SDK's init as
// a duplicate reference.)
//
// Flow: validate product + offer + platform fee (same math as process-escrow)
// → compute the Monnify gateway fee (1.5% of the total, rounded up) → insert
// a PENDING checkout row (type 'debit', status 'pending') → return the
// reference, the totals and the buyer's name + email for the SDK.
//
// The checkout row is the single record the webhook and the reconcile use to
// find this payment again. Its status moves pending → 'successful' (escrow
// created) or 'failed' (refunded / cancelled) exactly once, by the reconcile
// function only.
//
// No Monnify env vars are needed here. The SDK's apiKey + contractCode are
// public SDK credentials (like Paystack's public key) and live in the app
// as NEXT_PUBLIC_MONNIFY_API_KEY / NEXT_PUBLIC_MONNIFY_CONTRACT_CODE.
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
 * functions cannot import from src/) — keep the copies in sync. The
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

    const body = await req.json();
    const productId = body.productId;
    const offerPrice = body.offerPrice ? Number(body.offerPrice) : null;
    if (!productId) throw new Error('Product ID is missing');

    // 1. Fetch product (same guards as process-escrow). Only a live listing
    // can be checked out — DRAFT, PENDING_REVIEW and REJECTED are rejected
    // here, not just SOLD (same check as flutterwave-checkout-initialize).
    const { data: product, error: productError } = await supabase.from('products').select('*').eq('id', productId).single();
    if (productError) throw new Error(`Database Error (Product): ${productError.message}`);
    if (!product) throw new Error('Product not found');
    if (product.status !== 'ACTIVE' && product.status !== 'APPROVED') throw new Error('This item is not available for purchase');
    if (product.seller_id === user.id) throw new Error('You cannot purchase your own item');

    // 2. Final item price (base price vs negotiated offer)
    // L22: same non-finite / non-positive basePrice guard as the
    // Flutterwave init — a listing with no usable price is never quoted.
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

    // Price bait-and-switch guard: the buyer saw a price on the product
    // page; if the seller changed the price since, refuse instead of
    // charging the new price. M-07: the check runs AFTER the offer is
    // applied and compares against the final itemPrice (offer included) —
    // comparing against basePrice falsely rejected every negotiated
    // checkout. H-05 / B-L3: expectedPrice is REQUIRED server-side — an
    // absent or non-finite value is rejected with 400, like the other
    // two entry points.
    if (body.expectedPrice == null) {
      throw new Error('The price of this item could not be confirmed. Please go back and try again.');
    }
    const expectedPrice = Number(body.expectedPrice);
    if (!Number.isFinite(expectedPrice)) {
      throw new Error('The price of this item could not be confirmed. Please go back and try again.');
    }
    if (expectedPrice !== itemPrice) {
      throw new Error('The price of this item has changed. Please review the new price and try again.');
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

    // 4. Monnify gateway fee: 1.5% of the total, rounded UP so the collected
    // amount always covers it. The buyer pays total + fee; the escrow
    // amounts (item price, seller net) stay exact. VAT on the fee and the
    // fee-on-gross rounding (a few naira) are absorbed by Vendi for now.
    // NOTE: this is Monnify's fee, uncapped — Vendi cannot cap what
    // Monnify charges. A ₦2,000 cap was added here and reverted: the buy
    // page's comment claimed Monnify caps local-card fees at ₦2,000, but
    // that is unverified, and if Monnify actually takes 1.5% uncapped
    // while we only collect ₦2,000, Vendi pays the rest out of its own
    // pocket. Only re-add a cap once a real Monnify settlement proves
    // the fee is capped (and then cap the client too, so both agree).
    const gatewayFee = Math.ceil(totalCharge * 0.015);
    const gatewayTotal = totalCharge + gatewayFee;

    // 5. The buyer's wallet must exist (the buy page creates it on first
    // checkout). Its id anchors the checkout row; the balance is NOT debited.
    const { data: wallet, error: walletError } = await supabase.from('wallets').select('id').eq('user_id', user.id).maybeSingle();
    if (walletError) throw new Error(`Database Error (Wallet): ${walletError.message}`);
    if (!wallet) throw new Error('Wallet not found. Open your wallet once, then try again.');

    // 6. Buyer name + email for the Monnify checkout modal
    const { data: buyerProfile } = await supabase.from('users').select('full_name').eq('id', user.id).maybeSingle();
    const customerName =
      buyerProfile?.full_name || (user.user_metadata as any)?.full_name || 'Vendi Buyer';
    const customerEmail = user.email;
    if (!customerEmail) throw new Error('Your account has no email address. Add one, then try again.');

    // 7. Unique payment reference. Monnify rejects a reference it has seen
    // before, so this is generated fresh on every attempt with a full UUID
    // (122 bits of entropy) — never Date-based, so two initializes in the
    // same millisecond cannot collide. The MON- prefix is kept so existing
    // prefix lookups still work. The SDK initializes the payment with
    // this reference.
    const paymentReference =
      `MON-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;

    // 8. Pending checkout row — the reconcile anchor. Status 'pending' is the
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
      title: `Monnify Checkout: ${product.title}`,
      reference: paymentReference,
      metadata: {
        item_price: itemPrice,
        buyer_fee_paid: buyerFee,
        seller_fee_owed: sellerFee,
        platform_revenue: platformRevenue,
        platform_fee_percentage: platformFeePercent,
        is_promo: settings.is_launch_promo_active,
        was_negotiated: !!offerPrice,
        provider: 'monnify',
        gateway_fee: gatewayFee,
        gateway_total: gatewayTotal,
        payment_reference: paymentReference,
        monnify_transaction_reference: null,
        escrow_created: false,
      },
    });
    if (rowError) throw new Error(`Failed to record checkout: ${rowError.message}`);

    // 9. Return the details the SDK needs. The app opens MonnifySDK with
    // these values (plus the public apiKey + contractCode from its own env).
    // The SDK initializes the payment; the reconcile verifies it.
    return new Response(JSON.stringify({
      success: true,
      paymentReference,
      gatewayTotal,
      gatewayFee,
      customerName,
      customerEmail,
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200,
    });
  } catch (error: any) {
    console.error('Monnify checkout initialize error:', error);
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 400,
    });
  }
});
