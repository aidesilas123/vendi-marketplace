// supabase/functions/flutterwave-fee-initialize/index.ts
//
// Starts a Flutterwave payment for a fee (verification or sponsorship).
// The Flutterwave Inline modal collects the payment client-side, so this
// function does NOT call Flutterwave — it only validates, quotes the fee +
// gateway fee, and creates the PENDING row the reconcile later settles.
//
// POST { kind: 'verification' | 'sponsorship', productId?, document_url?,
//        selfie_url?, document_type? } with the user JWT.
// Returns { success, paymentReference, gatewayTotal, gatewayFee,
//           gatewayVat, customerName, customerEmail }.
//   { success: true, alreadyPaid: true } — verification was already paid
//     (a pending or approved verification already exists).
//   { success: true, already_paid: false, free_retry: true } — the last
//     verification was rejected, so the retry is free: no row is created
//     and no payment is started. The app re-files the application without
//     a payment method.
//
// Fee math: Flutterwave local collections are 2% of the fee amount, plus
// 7.5% VAT charged ON the gateway fee, both rounded up. The buyer pays
// fee + gateway fee + VAT on top. Example: verification ₦1,500 → ₦30 fee
// + ₦3 VAT = ₦1,533 total. Sponsorship ₦1,000 → ₦20 fee + ₦2 VAT =
// ₦1,022 total.
//
// No Flutterwave env vars are needed here. The public key is a public
// client credential and lives in the app as
// NEXT_PUBLIC_FLUTTERWAVE_PUBLIC_KEY. The SECRET key stays only in
// Supabase secrets (webhook + reconcile).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const VERIFICATION_FEE = 1500; // keep in sync with verification/page.tsx
const SPONSOR_PRICE = 1000; // keep in sync with sponsorships/page.tsx
const SPONSOR_DAYS = 7;
const GATEWAY_RATE = 0.02; // Flutterwave local collections 2%
const GATEWAY_VAT_RATE = 0.075; // 7.5% VAT charged on the gateway fee

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

// Finds a still-pending fee row for this user + kind (+ product for
// sponsorship), ANY provider. Used by the resume guard and by the
// unique-violation race fallback on insert, so both paths see the same row.
async function findPendingFeeRow(userId: string, kind: string, productId: string | null) {
  let pendingQuery = supabase
    .from('transactions')
    .select('reference, metadata')
    .eq('user_id', userId)
    .eq('type', 'debit')
    .eq('status', 'pending')
    .eq('metadata->>kind', kind)
    .order('created_at', { ascending: false })
    .limit(1);
  if (kind === 'sponsorship' && productId) {
    pendingQuery = pendingQuery.eq('metadata->>product_id', productId);
  }
  const { data } = await pendingQuery.maybeSingle();
  return data ?? null;
}

// M-24: a resumed fee payment must file the documents the user just
// uploaded, not the ones from the first attempt. Updates the pending
// row's metadata with the new document fields before it is returned.
async function refreshResumeDocuments(rowReference: string, body: any) {
  const docType = body?.document_type;
  const docUrl = body?.document_url;
  const selfieUrl = body?.selfie_url;
  if (docType == null && docUrl == null && selfieUrl == null) return;
  const { data: row } = await supabase
    .from('transactions')
    .select('metadata')
    .eq('reference', rowReference)
    .maybeSingle();
  if (!row) return;
  const meta = { ...(row.metadata ?? {}) };
  if (docType != null) meta.document_type = docType;
  if (docUrl != null) meta.document_url = docUrl;
  if (selfieUrl != null) meta.selfie_url = selfieUrl;
  await supabase.from('transactions').update({ metadata: meta }).eq('reference', rowReference);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized');

    // M-21: fail-closed per-user rate limit (20/hour). A limiter outage
    // is a 503, never an open door.
    let rlAllowed: boolean;
    try {
      const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
        p_user_id: user.id,
        p_fn: 'flutterwave-fee-initialize',
        p_limit: 20,
        p_window_minutes: 60,
      });
      if (rlError) throw rlError;
      rlAllowed = rlData === true;
    } catch (e) {
      console.error('[flutterwave-fee-initialize] rate-limit check failed:', e);
      return json({ success: false, error: 'Fee payment is temporarily unavailable. Please try again shortly.' }, 503);
    }
    if (!rlAllowed) {
      return json({ success: false, error: 'Too many fee payment attempts. Please try again later.' }, 429);
    }

    const body = await req.json().catch(() => ({}));
    const kind = body?.kind;
    if (kind !== 'verification' && kind !== 'sponsorship') throw new Error('Unknown fee kind');

    let fee = 0;
    let title = '';
    let productId: string | null = null;
    const meta: Record<string, unknown> = { provider: 'flutterwave', kind };

    if (kind === 'verification') {
      // One-time fee. A pending or approved verification means it was
      // already paid — never charge again. A rejected verification means
      // the retry is free: return free_retry and create NO row, so the app
      // re-files the application without a payment method.
      const { data: prior, error: priorError } = await supabase
        .from('verifications')
        .select('id, status')
        .eq('user_id', user.id)
        .limit(1);
      if (priorError) throw new Error(`Database Error (Verification): ${priorError.message}`);
      if (prior && prior.length > 0) {
        // H-15: the admin writes 'stopped' on rejection, but older code
        // (and the terms) call it 'rejected' — accept both spellings, so
        // the free retry can never be unreachable because of vocabulary.
        // The DB check constraint (supabase_notes/
        // add-verification-status-constraint.sql) pins the allowed
        // spellings so they cannot drift again.
        const isRejected = ['stopped', 'rejected'].includes(String(prior[0].status ?? '').toLowerCase());
        if (isRejected) {
          return json({ success: true, already_paid: false, free_retry: true });
        }
        return json({ success: true, alreadyPaid: true });
      }
      fee = VERIFICATION_FEE;
      title = 'Verification fee';
      meta.document_url = body?.document_url ?? null;
      meta.selfie_url = body?.selfie_url ?? null;
      meta.document_type = body?.document_type ?? null;
    } else {
      productId = body?.productId ?? body?.product_id ?? null;
      if (!productId) throw new Error('Missing product_id');
      const { data: product, error: productError } = await supabase
        .from('products')
        .select('id, seller_id, status, title')
        .eq('id', productId)
        .single();
      if (productError || !product) throw new Error('Listing not found');
      if (product.seller_id !== user.id) throw new Error('This is not your listing');
      if (product.status !== 'ACTIVE' && product.status !== 'APPROVED') {
        throw new Error('Only an active listing can be sponsored');
      }
      fee = SPONSOR_PRICE;
      title = `Sponsored: ${product.title}`;
      meta.product_id = productId;
      meta.sponsor_days = SPONSOR_DAYS;
    }

    // Flutterwave gateway fee: 2% of the fee, rounded UP so the collected
    // amount always covers it, plus 7.5% VAT on the fee, also rounded up.
    const gatewayFee = Math.ceil(fee * GATEWAY_RATE);
    const gatewayVat = Math.ceil(gatewayFee * GATEWAY_VAT_RATE);
    const gatewayTotal = fee + gatewayFee + gatewayVat;

    // Unique transaction reference. Flutterwave rejects a tx_ref it has
    // seen before, so this is generated fresh on every attempt with a full
    // UUID (122 bits of entropy). The Inline modal collects the payment
    // with this tx_ref.
    const paymentReference =
      `FLW-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;

    const { data: profile } = await supabase
      .from('users')
      .select('full_name')
      .eq('id', user.id)
      .maybeSingle();
    const customerName = profile?.full_name || user.email || 'Vendi user';
    const customerEmail = user.email || '';

    // The payer's wallet must exist (the fee pages create it on first
    // use). Its id anchors the fee row; the balance is NOT debited — the
    // money comes from Flutterwave, and a refund (if fulfilment fails)
    // is credited to this wallet.
    const { data: wallet } = await supabase
      .from('wallets')
      .select('id')
      .eq('user_id', user.id)
      .maybeSingle();
    if (!wallet) throw new Error('Wallet not found');

    // H-20 — idempotency, cross-provider: a still-pending fee row for
    // this user + kind (+ product for sponsorship) is returned instead of
    // starting a second one — whichever provider started it. Two rapid
    // taps (or a double submit) would otherwise create two rows the buyer
    // could pay twice, and a Monnify row does not block a Flutterwave row
    // (or vice versa) without this. A pending row is still payable: its
    // tx_ref is fresh and unused, so the app opens Inline with it.
    //
    // A row started by ANOTHER provider is NOT returned as a Flutterwave
    // payment: the app opens the checkout for the provider it called, so
    // handing it a Monnify reference would strand the payment (the
    // Flutterwave reconcile refuses Monnify rows). Instead the caller
    // gets a 400 naming the pending provider, so they complete that
    // payment first instead of paying twice.
    const pendingRow = await findPendingFeeRow(user.id, kind, productId);
    if (pendingRow) {
      const pm = pendingRow.metadata ?? {};
      const pendingProvider = String(pm.provider ?? 'flutterwave');
      if (pendingProvider !== 'flutterwave') {
        return json({
          success: false,
          error: `A ${pendingProvider} payment for this ${kind === 'verification' ? 'verification fee' : 'sponsorship'} is already pending (${pendingRow.reference}). Complete it first — starting a second payment would charge you twice.`,
          alreadyPending: true,
          provider: pendingProvider,
          paymentReference: pendingRow.reference,
        }, 400);
      }
      // M-24: file the documents from THIS request on the resumed row,
      // so a re-uploaded (corrected) document is what gets reviewed.
      if (kind === 'verification') await refreshResumeDocuments(pendingRow.reference, body);
      return json({
        success: true,
        resumed: true,
        paymentReference: pendingRow.reference,
        gatewayTotal: Number(pm.gateway_total ?? 0),
        gatewayFee: Number(pm.gateway_fee ?? 0),
        gatewayVat: Number(pm.gateway_vat ?? 0),
        customerName,
        customerEmail,
      });
    }

    const { error: insertError } = await supabase.from('transactions').insert({
      user_id: user.id,
      wallet_id: wallet.id,
      type: 'debit',
      status: 'pending',
      amount: -gatewayTotal,
      title,
      reference: paymentReference,
      metadata: {
        ...meta,
        fee_amount: fee,
        fee,
        gateway_fee: gatewayFee,
        gateway_vat: gatewayVat,
        gateway_total: gatewayTotal,
        payment_reference: paymentReference,
        flutterwave_transaction_id: null,
        fee_paid: false,
      },
    });
    if (insertError) {
      // A concurrent initialize created the row first — the partial
      // unique index on pending fee rows (supabase_notes/
      // add-pending-fee-unique-index.sql) rejects the second insert.
      // Return the row that won instead of failing the buyer.
      if ((insertError as any)?.code === '23505') {
        const racedRow = await findPendingFeeRow(user.id, kind, productId);
        if (racedRow) {
          const rm = racedRow.metadata ?? {};
          const racedProvider = String(rm.provider ?? 'flutterwave');
          if (racedProvider === 'flutterwave') {
            if (kind === 'verification') await refreshResumeDocuments(racedRow.reference, body);
            return json({
              success: true,
              resumed: true,
              paymentReference: racedRow.reference,
              gatewayTotal: Number(rm.gateway_total ?? 0),
              gatewayFee: Number(rm.gateway_fee ?? 0),
              gatewayVat: Number(rm.gateway_vat ?? 0),
              customerName,
              customerEmail,
            });
          }
          return json({
            success: false,
            error: `A ${racedProvider} payment for this ${kind === 'verification' ? 'verification fee' : 'sponsorship'} is already pending (${racedRow.reference}). Complete it first — starting a second payment would charge you twice.`,
            alreadyPending: true,
            provider: racedProvider,
            paymentReference: racedRow.reference,
          }, 400);
        }
      }
      throw new Error('Could not start the fee payment');
    }

    return json({ success: true, paymentReference, gatewayTotal, gatewayFee, gatewayVat, customerName, customerEmail });
  } catch (e: any) {
    return json({ success: false, error: e?.message || 'Could not start the fee payment' }, 400);
  }
});
