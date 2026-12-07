// supabase/functions/flutterwave-wallet-fund-initialize/index.ts
//
// Starts a Flutterwave wallet-funding payment. The Flutterwave Inline
// modal collects the payment client-side, so this function does NOT call
// Flutterwave - it only validates the amount, quotes the gateway fee,
// and creates the PENDING row the reconcile later settles. Replaces the
// old Monnify virtual-account funding: no virtual accounts, no Monnify.
//
// POST { amount } (whole naira) with the user JWT.
// Returns { success, paymentReference, fundingAmount, gatewayTotal,
//           gatewayFee, gatewayVat, customerName, customerEmail }.
//   { success: true, resumed: true, ... } - a still-pending funding for
//     the same amount already exists; its reference is returned instead
//     of starting a second one.
//
// Amount limits: whole naira only, min 100, max 1,000,000. The wallet is
// credited the funding amount ONLY - the gateway fee + VAT are what the
// user pays on top and are never credited (Flutterwave keeps them).
//
// Gateway fee math (same as the fee initialize): Flutterwave local
// collections are 2% of the funding amount, plus 7.5% VAT charged ON
// the gateway fee, both rounded up. Example: fund 5,000 -> 100 fee +
// 8 VAT = 5,108 total; the wallet is credited 5,000.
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

const MIN_FUND_AMOUNT = 100; // keep in sync with the fund-wallet screen
const MAX_FUND_AMOUNT = 1000000; // keep in sync with the fund-wallet screen
const GATEWAY_RATE = 0.02; // Flutterwave local collections 2%
const GATEWAY_VAT_RATE = 0.075; // 7.5% VAT charged on the gateway fee

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

// Finds a still-pending wallet-funding row for this user + amount, ANY
// provider. Used by the resume guard and by the unique-violation race
// fallback on insert, so both paths see the same row. A funding is a
// distinct amount, so the guard is per amount: funding 5,000 twice in a
// row resumes the first attempt instead of starting a second payment
// the user could pay twice by accident, while a different amount is
// always a new funding.
async function findPendingFundingRow(userId: string, amount: number) {
  const { data } = await supabase
    .from('transactions')
    .select('reference, metadata')
    .eq('user_id', userId)
    .eq('type', 'debit')
    .eq('status', 'pending')
    .eq('metadata->>kind', 'wallet_funding')
    .eq('metadata->>funding_amount', String(amount))
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

// The stored quote for a resumed row, so the app re-opens checkout with
// the same totals the row was created with.
function quoteFromMeta(meta: any) {
  return {
    gatewayTotal: Number(meta.gateway_total ?? 0),
    gatewayFee: Number(meta.gateway_fee ?? 0),
    gatewayVat: Number(meta.gateway_vat ?? 0),
  };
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
        p_fn: 'flutterwave-wallet-fund-initialize',
        p_limit: 20,
        p_window_minutes: 60,
      });
      if (rlError) throw rlError;
      rlAllowed = rlData === true;
    } catch (e) {
      console.error('[flutterwave-wallet-fund-initialize] rate-limit check failed:', e);
      return json({ success: false, error: 'Wallet funding is temporarily unavailable. Please try again shortly.' }, 503);
    }
    if (!rlAllowed) {
      return json({ success: false, error: 'Too many funding attempts. Please try again later.' }, 429);
    }

    const body = await req.json().catch(() => ({}));
    const amount = Number(body?.amount ?? body?.fundingAmount);
    if (!Number.isFinite(amount) || !Number.isInteger(amount)) {
      throw new Error('Amount must be a whole number of naira');
    }
    if (amount < MIN_FUND_AMOUNT) {
      throw new Error(`Minimum funding amount is ₦${MIN_FUND_AMOUNT.toLocaleString('en-NG')}`);
    }
    if (amount > MAX_FUND_AMOUNT) {
      throw new Error(`Maximum funding amount is ₦${MAX_FUND_AMOUNT.toLocaleString('en-NG')}`);
    }

    // Flutterwave gateway fee: 2% of the funding amount, rounded UP so
    // the collected amount always covers it, plus 7.5% VAT on the fee,
    // also rounded up. The wallet is credited the funding amount only.
    const gatewayFee = Math.ceil(amount * GATEWAY_RATE);
    const gatewayVat = Math.ceil(gatewayFee * GATEWAY_VAT_RATE);
    const gatewayTotal = amount + gatewayFee + gatewayVat;

    // Unique transaction reference. Flutterwave rejects a tx_ref it has
    // seen before, so this is generated fresh on every attempt with a
    // full UUID (122 bits of entropy). The Inline modal collects the
    // payment with this tx_ref. Prefix FLW-WALLET- routes the webhook
    // to the wallet-fund reconcile; never MON- (Monnify is not used).
    const paymentReference =
      `FLW-WALLET-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;

    const { data: profile } = await supabase
      .from('users')
      .select('full_name')
      .eq('id', user.id)
      .maybeSingle();
    const customerName = profile?.full_name || user.email || 'Vendi user';
    const customerEmail = user.email || '';

    // The wallet must exist (the wallet pages create it on first use).
    // Its id anchors the funding row; the balance is credited by the
    // reconcile, not here.
    const { data: wallet } = await supabase
      .from('wallets')
      .select('id')
      .eq('user_id', user.id)
      .maybeSingle();
    if (!wallet) throw new Error('Wallet not found');

    // Idempotency: a still-pending funding for this user + amount is
    // returned instead of starting a second one. Two rapid taps (or a
    // double submit) would otherwise create two rows the user could pay
    // twice, and a funding started by ANOTHER provider does not block a
    // Flutterwave row without this. A pending row is still payable: its
    // tx_ref is fresh and unused, so the app opens Inline with it.
    //
    // A row started by ANOTHER provider is NOT returned as a Flutterwave
    // payment: the app opens the checkout for the provider it called, so
    // handing it a Monnify reference would strand the payment (the
    // Flutterwave reconcile refuses Monnify rows). Instead the caller
    // gets a 400 naming the pending provider, so they complete that
    // payment first instead of paying twice.
    const pendingRow = await findPendingFundingRow(user.id, amount);
    if (pendingRow) {
      const pm = pendingRow.metadata ?? {};
      const pendingProvider = String(pm.provider ?? 'flutterwave');
      if (pendingProvider !== 'flutterwave') {
        return json({
          success: false,
          error: `A ${pendingProvider} wallet funding of ₦${amount.toLocaleString('en-NG')} is already pending (${pendingRow.reference}). Complete it first — starting a second payment would charge you twice.`,
          alreadyPending: true,
          provider: pendingProvider,
          paymentReference: pendingRow.reference,
        }, 400);
      }
      const quote = quoteFromMeta(pm);
      return json({
        success: true,
        resumed: true,
        paymentReference: pendingRow.reference,
        fundingAmount: amount,
        ...quote,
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
      title: 'Wallet funding',
      reference: paymentReference,
      metadata: {
        provider: 'flutterwave',
        kind: 'wallet_funding',
        funding_amount: amount,
        gateway_fee: gatewayFee,
        gateway_vat: gatewayVat,
        gateway_total: gatewayTotal,
        payment_reference: paymentReference,
        flutterwave_transaction_id: null,
        funded: false,
      },
    });
    if (insertError) {
      // A concurrent initialize created the row first - the partial
      // unique index on pending funding rows (supabase_notes/
      // add-pending-wallet-funding-unique-index.sql) rejects the second
      // insert. Return the row that won instead of failing the user.
      if ((insertError as any)?.code === '23505') {
        const racedRow = await findPendingFundingRow(user.id, amount);
        if (racedRow) {
          const rm = racedRow.metadata ?? {};
          const racedProvider = String(rm.provider ?? 'flutterwave');
          if (racedProvider === 'flutterwave') {
            const quote = quoteFromMeta(rm);
            return json({
              success: true,
              resumed: true,
              paymentReference: racedRow.reference,
              fundingAmount: amount,
              ...quote,
              customerName,
              customerEmail,
            });
          }
          return json({
            success: false,
            error: `A ${racedProvider} wallet funding of ₦${amount.toLocaleString('en-NG')} is already pending (${racedRow.reference}). Complete it first — starting a second payment would charge you twice.`,
            alreadyPending: true,
            provider: racedProvider,
            paymentReference: racedRow.reference,
          }, 400);
        }
      }
      throw new Error('Could not start the wallet funding');
    }

    return json({ success: true, paymentReference, fundingAmount: amount, gatewayTotal, gatewayFee, gatewayVat, customerName, customerEmail });
  } catch (e: any) {
    return json({ success: false, error: e?.message || 'Could not start the wallet funding' }, 400);
  }
});
