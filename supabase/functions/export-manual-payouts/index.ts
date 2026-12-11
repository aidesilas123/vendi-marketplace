// supabase/functions/export-manual-payouts/index.ts
//
// Manual payout export (admin only). Returns the pending withdrawals as a
// CSV for Aide to upload to the Flutterwave dashboard, and atomically flips
// those rows to 'processing' so the next export skips them.
//
// WHY MANUAL: live Flutterwave transfers need a whitelisted static IP.
// Supabase Edge Functions have no fixed egress IP, and the Oracle proxy
// is blocked on a card. Until the card is ready, payouts go by hand:
// export the CSV, upload it in the Flutterwave dashboard, and the
// transfer.completed webhook (or the reconcile sweep) flips each row to
// successful. A failed transfer flips back to 'pending' and appears in
// the next export.
//
// HOW DOUBLE-PAY IS AVOIDED: the CSV itself remembers nothing — the
// status column is the memory. Only status='pending' rows are exported,
// and the export flips them to 'processing' in the SAME database UPDATE
// that selects them, so a second export (even a concurrent one) cannot
// pick the same rows twice: its status filter no longer matches them.
// After the dashboard transfer, 'processing' rows are settled by the
// webhook (flutterwave-webhook, transfer.completed) or by the
// reconcile-withdrawals sweep (which checks 'processing' rows by
// reference). Success -> 'successful' (never exported again). Failure ->
// back to 'pending' (appears in the next export).
//
// CSV columns (Flutterwave dashboard bulk-transfer format):
//   reference     the VENDI-... withdrawal reference (the webhook and the
//                 reconcile match on this — do not edit it in the CSV)
//   amount        what the user receives (the SEND amount, not the entered
//                 amount — the fee is already handled by the hybrid rule)
//   fee           the Flutterwave transfer fee for this withdrawal
//   bank_code     Flutterwave bank code (e.g. 044)
//   account_number the beneficiary account number
//   account_name  the beneficiary name (provider-verified)
//
// The transaction row's amount is the SEND amount stored as a negative
// debit, so the CSV uses its absolute value. The fee lives in metadata
// (see initiate_withdrawal / withdrawal-fee.sql).
//
// Admin-only: verify_jwt = true in config.toml, plus the getUser +
// users.is_admin check below (same pattern as admin-review-listing).
// The service-role client bypasses RLS, so users.is_admin is readable
// here even though the client cannot read it.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const MAX_ROWS = 500; // one export batch; oldest first

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

/** One CSV field: quote it when it contains a comma, quote or newline. */
function csvField(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** Money as a plain number with two decimals (no currency symbol, no commas). */
function money(value: unknown): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0.00';
  return Math.abs(n).toFixed(2);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    // Admin-only: the caller's users row must have is_admin = true.
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Missing Authorization header' }, 401);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) return json({ error: 'Unauthorized access' }, 401);
    const { data: caller, error: callerError } = await supabase
      .from('users')
      .select('is_admin')
      .eq('id', user.id)
      .maybeSingle();
    if (callerError || !caller?.is_admin) {
      return json({ error: 'Admin access required' }, 403);
    }

    // Atomically claim the pending withdrawals: one UPDATE that both flips
    // them to 'processing' and returns the flipped rows. The status filter
    // is part of the UPDATE, so a concurrent export cannot claim the same
    // rows — by the time it runs, they are already 'processing' and no
    // longer match. Oldest first, so the longest-waiting sellers are paid
    // first. Only Flutterwave withdrawals are exported (the manual path is
    // Flutterwave-only; Monnify rows stay pending for their own flow).
    const { data: rows, error: claimError } = await supabase
      .from('transactions')
      .update({ status: 'processing', updated_at: new Date().toISOString() })
      .eq('type', 'debit')
      .eq('status', 'pending')
      .like('reference', 'VENDI-%')
      .eq('metadata->>transaction_kind', 'withdrawal')
      .eq('metadata->>provider', 'flutterwave')
      .select('id, reference, amount, metadata, created_at')
      .order('created_at', { ascending: true })
      .limit(MAX_ROWS);
    if (claimError) {
      console.error('[export-manual-payouts] could not claim pending withdrawals:', claimError);
      throw new Error('Could not export payouts. Try again.');
    }

    const exported = rows ?? [];
    const lines = ['reference,amount,fee,bank_code,account_number,account_name'];
    for (const tx of exported) {
      const meta = (tx as { metadata?: Record<string, unknown> }).metadata ?? {};
      lines.push(
        [
          csvField(String(tx.reference ?? '')),
          money(tx.amount),
          money(meta.fee),
          csvField(String(meta.bank_code ?? '')),
          csvField(String(meta.account_number ?? '')),
          csvField(String(meta.beneficiary_name ?? '')),
        ].join(','),
      );
    }
    const csv = lines.join('\r\n') + '\r\n';
    const stamp = new Date().toISOString().slice(0, 10);

    console.log(`[export-manual-payouts] exported ${exported.length} withdrawal(s) for ${user.id}`);
    return new Response(csv, {
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="vendi-manual-payouts-${stamp}.csv"`,
        'X-Exported-Count': String(exported.length),
      },
      status: 200,
    });
  } catch (error) {
    console.error('[export-manual-payouts] error:', error);
    return json({ error: 'Could not export payouts. Try again.' }, 500);
  }
});
