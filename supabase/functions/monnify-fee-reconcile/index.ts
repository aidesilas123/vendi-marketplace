// supabase/functions/monnify-fee-reconcile/index.ts
//
// Settles a Monnify fee payment (verification or sponsorship). THE single
// writer for fee fulfilment: it verifies the payment with Monnify, then
// fulfils it exactly once. A payment can succeed while fulfilment fails
// (listing sold/deleted) — the money is refunded to the wallet, never lost.
//
// POST { paymentReference, transactionReference?, cancelled? }.
// Auth: service role key (from the webhook) OR the user JWT (must own the row).
// Returns { paid, kind, ... } / { paid: false, cancelled | dead | not_started }.
//
// The gate: the fee row's status moves pending → 'processing' →
// 'successful' / 'failed' exactly once, with conditional updates (only if
// still 'pending'). The row is CLAIMED (pending → processing) BEFORE the
// fee effect is applied — a concurrent reconcile can never write +7 days
// twice for one payment, and a second run sees the new status and returns
// the stored outcome instead of acting. A row stuck in 'processing' (a
// crash between the claim and the final mark) is reaped back to 'pending'
// after 10 minutes without an update, so it can be retried instead of
// stranding.
//
// Security: the verified paymentReference MUST equal our paymentReference —
// otherwise one PAID Monnify payment could fulfil many fee rows.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// SEC-09: MONNIFY_BASE_URL wins when set (same as the webhook and
// process-withdrawal); MONNIFY_MODE is only the fallback, so a go-live
// that sets the base URL cannot leave this function on sandbox.
const MONNIFY_BASE =
  Deno.env.get('MONNIFY_BASE_URL') ??
  (Deno.env.get('MONNIFY_MODE') === 'live' ? 'https://api.monnify.com' : 'https://sandbox.monnify.com');
const SPONSOR_DAYS = 7;
const DEAD_STATUSES = ['FAILED', 'EXPIRED', 'ABANDONED', 'CANCELLED', 'REVERSED'];

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

const round2 = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function monnifyAccessToken(): Promise<string> {
  const apiKey = Deno.env.get('MONNIFY_API_KEY')!;
  const secretKey = Deno.env.get('MONNIFY_SECRET_KEY')!;
  if (!apiKey || !secretKey) throw new Error('Monnify API keys are not configured');
  const credentials = btoa(`${apiKey}:${secretKey}`);
  const res = await fetch(`${MONNIFY_BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${credentials}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const data = await res.json().catch(() => ({}));
  const token = data?.responseBody?.accessToken;
  if (!res.ok || !data?.requestSuccessful || !token) {
    throw new Error(`Monnify login failed: ${data?.responseMessage ?? res.status}`);
  }
  return token as string;
}

async function verifyWithMonnify(transactionReference: string) {
  const token = await monnifyAccessToken();
  const res = await fetch(
    `${MONNIFY_BASE}/api/v2/transactions/${encodeURIComponent(transactionReference)}`,
    { method: 'GET', headers: { 'Authorization': `Bearer ${token}` } },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.requestSuccessful || !data?.responseBody) {
    throw new Error(`Monnify status check failed: ${data?.responseMessage ?? res.status}`);
  }
  return data.responseBody;
}

async function verifyByPaymentReference(paymentReference: string) {
  const token = await monnifyAccessToken();
  const res = await fetch(
    `${MONNIFY_BASE}/api/v2/merchant/transactions/query?paymentReference=${encodeURIComponent(paymentReference)}`,
    { method: 'GET', headers: { 'Authorization': `Bearer ${token}` } },
  );
  if (res.status === 404) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.requestSuccessful) {
    throw new Error(`Monnify lookup failed: ${data?.responseMessage ?? res.status}`);
  }
  return data.responseBody ?? null;
}

async function adjustBalance(walletId: string, delta: number) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data: w, error } = await supabase.from('wallets').select('balance').eq('id', walletId).single();
    if (error || !w) throw new Error('Wallet not found');
    const { data: updated, error: updateError } = await supabase
      .from('wallets')
      .update({ balance: round2(Number(w.balance) + delta), updated_at: new Date().toISOString() })
      .eq('id', walletId)
      .eq('balance', w.balance)
      .select('id');
    if (updateError) throw new Error('Failed to update balance');
    if (updated && updated.length > 0) return;
    await sleep(40 * (attempt + 1));
  }
  throw new Error('Wallet busy');
}

// Refunds a PAID fee whose fulfilment is impossible (listing gone). Moves the
// fee row pending -> failed exactly once, credits the wallet, records a refund row.
async function refundFee(row: any, meta: any, gatewayTotal: number, reason: string, monnifyTxRef: string) {
  const { data: claimed } = await supabase
    .from('transactions')
    .update({ status: 'failed', metadata: { ...meta, monnify_transaction_reference: monnifyTxRef, failure_reason: reason } })
    .eq('id', row.id)
    .in('status', ['pending', 'processing'])
    .select('id');
  if (!claimed || claimed.length === 0) return { refunded: false, already: true };
  await adjustBalance(row.wallet_id, gatewayTotal);
  await supabase.from('transactions').insert({
    user_id: row.user_id,
    wallet_id: row.wallet_id,
    type: 'refund',
    status: 'successful',
    amount: gatewayTotal,
    title: `Refund: ${row.title}`,
    reference: `RFND-${row.reference}`,
    metadata: { original_ref: row.reference, reason },
  });
  return { refunded: true };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method === 'GET') {
    return new Response('monnify-fee-reconcile is running', { headers: corsHeaders });
  }
  try {
    const body = await req.json().catch(() => ({}));
    const paymentReference = body?.paymentReference;
    if (!paymentReference) throw new Error('Missing paymentReference');

    const authHeader = req.headers.get('Authorization') ?? '';
    const isServiceRole = authHeader.includes(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '___none___');
    let callerId: string | null = null;
    if (!isServiceRole) {
      const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
      if (authError || !user) throw new Error('Unauthorized');
      callerId = user.id;
    }

    const { data: row, error: rowError } = await supabase
      .from('transactions')
      .select('*')
      .eq('reference', paymentReference)
      .eq('type', 'debit')
      .maybeSingle();
    if (rowError || !row) return json({ success: false, error: 'Fee payment not found' }, 404);
    const meta = row.metadata ?? {};
    const kind = meta.kind;
    if (kind !== 'verification' && kind !== 'sponsorship') {
      return json({ success: false, error: 'Not a fee payment' }, 400);
    }
    if (callerId && row.user_id !== callerId) return json({ success: false, error: 'Forbidden' }, 403);

    if (row.status === 'successful') {
      return json({ success: true, paid: true, kind, already: true });
    }
    if (row.status === 'failed' && meta.failure_reason === 'user_cancelled') {
      return json({ success: true, paid: false, kind, cancelled: true, already: true });
    }
    // A row stuck in 'processing' is a terminal trap: a crash between the
    // pending → processing claim and the final mark strands a paid row
    // forever, because this gate rejects it and no sweep reaps it. Allow
    // re-entry for a STALE processing row (not updated in 10 minutes):
    // the reaper below moves it back to 'pending' (only if it is still
    // 'processing' and still stale in the database), and this run then
    // claims it through the normal path. A fresh processing row is still
    // being worked by another run, so it keeps the stored outcome.
    const STALE_PROCESSING_MS = 10 * 60 * 1000;
    if (row.status === 'processing') {
      const updatedAt = row.updated_at ? new Date(row.updated_at).getTime() : 0;
      if (Date.now() - updatedAt > STALE_PROCESSING_MS) {
        const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS).toISOString();
        const { data: reaped } = await supabase
          .from('transactions')
          .update({ status: 'pending', updated_at: new Date().toISOString() })
          .eq('id', row.id)
          .eq('status', 'processing')
          .lt('updated_at', staleBefore)
          .select('id');
        if (!reaped || reaped.length === 0) {
          // Another run reaped it first (or it finished) — report its
          // current outcome instead of acting.
          const { data: fresh } = await supabase.from('transactions').select('status').eq('id', row.id).single();
          if (fresh?.status === 'successful') {
            return json({ success: true, paid: true, kind, already: true });
          }
          if (fresh?.status === 'failed') return json({ success: true, paid: false, kind, already: true });
          return json({ success: false, error: 'Payment is being processed by another run' }, 409);
        }
        // Reaped — fall through as a pending row; the claim below takes it.
      } else {
        return json({ success: true, paid: false, kind, already: true });
      }
    } else if (row.status !== 'pending') {
      return json({ success: true, paid: false, kind, already: true });
    }

    const gatewayTotal = Number(meta.gateway_total ?? Math.abs(Number(row.amount)));
    let monnifyTxRef = body?.transactionReference ?? meta.monnify_transaction_reference ?? null;

    let verified: any = null;
    try {
      verified = monnifyTxRef
        ? await verifyWithMonnify(monnifyTxRef)
        : await verifyByPaymentReference(paymentReference);
      // C1: the verified payment must belong to THIS fee row. Without this,
      // one PAID Monnify payment could fulfil many fee rows: pay once for
      // a ₦1,015 sponsorship, then reconcile a ₦1,523 verification row with
      // the same transaction reference. The response carries the
      // paymentReference the payment was made for — it must equal our
      // paymentReference. When the caller supplied a Monnify transaction
      // reference, the response must also carry that same reference.
      if (verified && String(verified.paymentReference ?? '') !== paymentReference) {
        throw new Error('Transaction reference does not match this payment');
      }
      if (verified && monnifyTxRef && verified.transactionReference && String(verified.transactionReference) !== String(monnifyTxRef)) {
        throw new Error('Transaction reference does not match this payment');
      }
    } catch (e: any) {
      return json({ success: true, paid: false, kind, error: e?.message || 'Monnify lookup failed' });
    }
    if (verified?.transactionReference) monnifyTxRef = String(verified.transactionReference);

    if (!verified) {
      if (body?.cancelled === true) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, failure_reason: 'user_cancelled' } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, kind, cancelled: true });
      }
      return json({ success: true, paid: false, kind, not_started: true, error: 'Monnify has no record of this payment yet' });
    }

    const status = String(verified.paymentStatus ?? '');
    const amountPaid = Number(verified.amountPaid ?? 0);
    if (status !== 'PAID' && status !== 'OVERPAID') {
      if (DEAD_STATUSES.includes(status)) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, failure_reason: status.toLowerCase() } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, kind, dead: true, paymentStatus: status });
      }
      if (body?.cancelled === true) {
        await supabase
          .from('transactions')
          .update({ status: 'failed', metadata: { ...meta, failure_reason: 'user_cancelled' } })
          .eq('id', row.id)
          .eq('status', 'pending');
        return json({ success: true, paid: false, kind, cancelled: true, paymentStatus: status });
      }
      return json({ success: true, paid: false, kind, paymentStatus: status });
    }
    if (amountPaid < gatewayTotal) {
      return json({ success: true, paid: false, kind, paymentStatus: 'PARTIALLY_PAID' });
    }

    // PAID — claim the row FIRST (pending → processing) before applying
    // the fee effect. If another run already claimed it, this touches 0
    // rows and we return that run's outcome instead of acting twice — so
    // a concurrent reconcile can never give 14 days for one sponsorship
    // payment or file two verifications. updated_at is stamped here so
    // the stale-processing re-entry above measures from the claim, not
    // from row creation.
    const { data: claimedRow } = await supabase
      .from('transactions')
      .update({
        status: 'processing',
        metadata: { ...meta, monnify_transaction_reference: monnifyTxRef },
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id');
    if (!claimedRow || claimedRow.length === 0) {
      const { data: fresh } = await supabase.from('transactions').select('status, metadata').eq('id', row.id).single();
      if (fresh?.status === 'successful') {
        return json({ success: true, paid: true, kind, already: true });
      }
      if (fresh?.status === 'failed') return json({ success: true, paid: false, kind, already: true });
      return json({ success: false, error: 'Payment is being processed by another run' }, 409);
    }

    // Fulfil exactly once. A failure here refunds the buyer in full —
    // the money is never kept for an unapplied fee.
    try {
    if (kind === 'verification') {
      const { data: prior } = await supabase
        .from('verifications')
        .select('id, status, attempts, document_type, document_url, selfie_url')
        .eq('user_id', row.user_id)
        .limit(1);
      if (!prior || prior.length === 0) {
        const { error: insertError } = await supabase.from('verifications').insert({
          user_id: row.user_id,
          document_type: meta.document_type ?? 'id',
          document_url: meta.document_url ?? null,
          selfie_url: meta.selfie_url ?? null,
          status: 'pending',
          fee_paid: true,
          fee_reference: paymentReference,
        });
        if (insertError) {
          // Re-check: another path may have filed it in the meantime.
          const { data: recheck } = await supabase
            .from('verifications')
            .select('id')
            .eq('user_id', row.user_id)
            .limit(1);
          if (!recheck || recheck.length === 0) throw new Error('Could not file the verification');
        }
      } else if (prior[0].status === 'stopped') {
        // A paid retry (old app / old initialize): re-file it with the new
        // documents instead of taking the money and leaving the application
        // rejected. Skipped when already pending — the initialize already
        // re-filed it, so this never double-counts the attempt.
        const priorRow = prior[0];
        const docType = meta.document_type === 'id_card' || meta.document_type === 'admission_letter'
          ? meta.document_type
          : priorRow.document_type;
        const { error: refileError } = await supabase
          .from('verifications')
          .update({
            document_type: docType,
            document_url: (meta.document_url as string | null) ?? priorRow.document_url,
            selfie_url: (meta.selfie_url as string | null) ?? priorRow.selfie_url,
            status: 'pending',
            fee_paid: true,
            fee_reference: paymentReference,
            attempts: ((priorRow as any).attempts ?? 1) + 1,
            updated_at: new Date().toISOString(),
          })
          .eq('id', priorRow.id);
        if (refileError) throw new Error('Could not re-file the verification');
      }
    } else {
      const productId = meta.product_id;
      const { data: product } = await supabase
        .from('products')
        .select('id, status, sponsored_until')
        .eq('id', productId)
        .maybeSingle();
      if (!product || (product.status !== 'ACTIVE' && product.status !== 'APPROVED')) {
        const r = await refundFee(row, meta, gatewayTotal, 'listing_unavailable', monnifyTxRef);
        return json({ success: true, paid: true, kind, refunded: r.refunded });
      }
      const base = product.sponsored_until && new Date(product.sponsored_until).getTime() > Date.now()
        ? new Date(product.sponsored_until).getTime()
        : Date.now();
      const sponsoredUntil = new Date(base + SPONSOR_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const { data: sponsored } = await supabase
        .from('products')
        .update({ sponsored_until: sponsoredUntil })
        .eq('id', productId)
        .in('status', ['ACTIVE', 'APPROVED'])
        .select('id');
      if (!sponsored || sponsored.length === 0) {
        const r = await refundFee(row, meta, gatewayTotal, 'listing_unavailable', monnifyTxRef);
        return json({ success: true, paid: true, kind, refunded: r.refunded });
      }
    }
    } catch (e: any) {
      // Fulfilment failed after the claim — refund the buyer in full.
      const r = await refundFee(row, meta, gatewayTotal, 'fulfilment_failed', monnifyTxRef);
      return json({ success: true, paid: true, kind, refunded: r.refunded, error: e?.message || 'Fulfilment failed' });
    }

    // Mark the fee row successful — only if it is still processing (it is
    // ours: we claimed it above). If this touches 0 rows, another run
    // already decided it; return that run's outcome.
    const { data: claimed } = await supabase
      .from('transactions')
      .update({
        status: 'successful',
        metadata: {
          ...meta,
          monnify_transaction_reference: monnifyTxRef,
          fee_paid: true,
        },
      })
      .eq('id', row.id)
      .eq('status', 'processing')
      .select('id');
    if (!claimed || claimed.length === 0) {
      return json({ success: true, paid: true, kind, already: true });
    }
    return json({ success: true, paid: true, kind, paymentStatus: status });
  } catch (e: any) {
    return json({ success: false, error: e?.message || 'Fee reconcile failed' }, 500);
  }
});
