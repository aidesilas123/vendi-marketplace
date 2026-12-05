// supabase/functions/monnify-fee-initialize/index.ts
//
// Starts a Monnify payment for a fee (verification or sponsorship). The SDK
// initializes the payment client-side, so this function does NOT call
// Monnify — it only validates, quotes the fee + gateway fee, and creates the
// PENDING row the reconcile later settles.
//
// POST { kind: 'verification' | 'sponsorship', product_id?, document_url?,
//        selfie_url?, document_type? } with the user JWT.
// Returns { success, paymentReference, gatewayTotal, gatewayFee,
//           customerName, customerEmail }.
//   { success: true, alreadyPaid: true } — verification was already paid.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const VERIFICATION_FEE = 1500; // keep in sync with verification/page.tsx
const SPONSOR_PRICE = 1000; // keep in sync with sponsorships/page.tsx
const SPONSOR_DAYS = 7;
const GATEWAY_RATE = 0.015; // Monnify local 1.5%

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

// H-20: finds a still-pending fee row for this user + kind (+ product
// for sponsorship), ANY provider — a Monnify row must not be started
// while a Flutterwave row for the same fee is still payable, or the
// buyer could pay twice.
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

// M-22: a verification may only be re-filed free when it was actually
// rejected. A pending application is still under review and must never
// be overwritten mid-review. Re-files are capped so a rejected
// applicant cannot re-queue forever.
const MAX_REFILING_ATTEMPTS = 5;
const REJECTED_STATUSES = ['stopped', 'rejected'];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized');
    const body = await req.json().catch(() => ({}));
    const kind = body?.kind;
    if (kind !== 'verification' && kind !== 'sponsorship') throw new Error('Unknown fee kind');

    let fee = 0;
    let title = '';
    let productId: string | null = null;
    const meta: Record<string, unknown> = { provider: 'monnify', kind };

    if (kind === 'verification') {
      const { data: prior } = await supabase
        .from('verifications')
        .select('id, fee_paid, status, attempts, document_type, document_url, selfie_url')
        .eq('user_id', user.id)
        .limit(1);
      const priorRow = prior && prior.length > 0 ? prior[0] : null;
      // H-21: only a row that actually paid gets the free re-file. A
      // prior row with fee_paid === false never paid, so it falls through
      // and starts a fresh payment below instead of becoming a pending
      // application for free. (Same gate as charge-verification-fee.)
      if (priorRow?.fee_paid === true) {
        // Already paid — a retry re-files with the new documents for free
        // and no payment is started. An approved user is left alone.
        // Missing fields fall back to the existing row so a partial body
        // never wipes the stored documents.
        // M-22: re-file only when the application was rejected
        // ('stopped' is what the admin writes; 'rejected' is the older
        // spelling). A pending application is still under review — error
        // instead of overwriting the evidence the admin is reviewing.
        // Re-files are capped at MAX_REFILING_ATTEMPTS.
        const priorStatus = String(priorRow.status ?? '').toLowerCase();
        if (priorStatus === 'pending') {
          throw new Error('Your application is still under review. You can re-submit it once it has been reviewed.');
        }
        if (priorStatus !== 'approved' && !REJECTED_STATUSES.includes(priorStatus)) {
          throw new Error('Your application cannot be re-submitted right now.');
        }
        if (priorStatus !== 'approved' && ((priorRow as any).attempts ?? 1) >= MAX_REFILING_ATTEMPTS) {
          throw new Error('You have reached the maximum number of re-submissions. Please contact support.');
        }
        if (priorRow.status !== 'approved') {
          const docType = body?.document_type === 'id_card' || body?.document_type === 'admission_letter'
            ? body.document_type
            : priorRow.document_type;
          const { error: refileError } = await supabase
            .from('verifications')
            .update({
              document_type: docType,
              document_url: body?.document_url ?? priorRow.document_url,
              selfie_url: body?.selfie_url ?? priorRow.selfie_url,
              status: 'pending',
              attempts: ((priorRow as any).attempts ?? 1) + 1,
              updated_at: new Date().toISOString(),
            })
            .eq('id', priorRow.id);
          if (refileError) throw new Error('Could not re-file the verification');
        }
        return json({ success: true, alreadyPaid: true });
      }
      fee = VERIFICATION_FEE;
      title = 'Verification fee';
      meta.document_url = body?.document_url ?? null;
      meta.selfie_url = body?.selfie_url ?? null;
      meta.document_type = body?.document_type ?? null;
    } else {
      productId = body?.product_id;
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

    // Monnify gateway fee: 1.5% of the fee, rounded up. Uncapped — see
    // monnify-checkout-initialize: Vendi cannot cap Monnify's fee, and a
    // ₦2,000 cap here would make Vendi pay the rest if Monnify takes the
    // full 1.5%. Only cap once a real settlement proves Monnify caps it.
    const gatewayFee = Math.ceil(fee * GATEWAY_RATE);
    const gatewayTotal = fee + gatewayFee;
    // Full UUID (122 bits of entropy), never Date-based — the MONFEE-
    // prefix is kept so existing prefix lookups still work.
    const paymentReference = `MONFEE-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;

    const { data: profile } = await supabase
      .from('users')
      .select('full_name')
      .eq('id', user.id)
      .maybeSingle();
    const customerName = profile?.full_name || user.email || 'Vendi user';
    const customerEmail = user.email || '';

    const { data: wallet } = await supabase
      .from('wallets')
      .select('id')
      .eq('user_id', user.id)
      .maybeSingle();
    if (!wallet) throw new Error('Wallet not found');

    // H-20: a still-pending fee row for the same kind (+ product),
    // whichever provider started it, blocks a second one. A Monnify row
    // is resumed; a row from another provider is named in a 400 so the
    // caller completes that payment first instead of paying twice.
    const pendingRow = await findPendingFeeRow(user.id, kind, productId);
    if (pendingRow) {
      const pm = pendingRow.metadata ?? {};
      const pendingProvider = String(pm.provider ?? 'monnify');
      if (pendingProvider !== 'monnify') {
        return json({
          success: false,
          error: `A ${pendingProvider} payment for this ${kind === 'verification' ? 'verification fee' : 'sponsorship'} is already pending (${pendingRow.reference}). Complete it first — starting a second payment would charge you twice.`,
          alreadyPending: true,
          provider: pendingProvider,
          paymentReference: pendingRow.reference,
        }, 400);
      }
      return json({
        success: true,
        resumed: true,
        paymentReference: pendingRow.reference,
        gatewayTotal: Number(pm.gateway_total ?? 0),
        gatewayFee: Number(pm.gateway_fee ?? 0),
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
        fee,
        gateway_fee: gatewayFee,
        gateway_total: gatewayTotal,
        payment_reference: paymentReference,
        monnify_transaction_reference: null,
        fee_paid: false,
      },
    });
    if (insertError) throw new Error('Could not start the fee payment');

    return json({ success: true, paymentReference, gatewayTotal, gatewayFee, customerName, customerEmail });
  } catch (e: any) {
    return json({ success: false, error: e?.message || 'Could not start the fee payment' }, 400);
  }
});
