// supabase/functions/save-payout-bank/index.ts
//
// Saves the user's own bank account for payouts and withdrawals, as
// collected by the wallet setup wizard (step 3).
//
// Why an edge function, not a client write: wallets has SELECT-only RLS
// (no client writes of any kind — balances and account numbers move only
// through edge functions, service role). The client cannot update the
// row itself, so this function does it after checking the JWT.
//
// POST { bankCode, bankName, accountNumber, accountName } with the user
// JWT. The account was already verified client-side through
// resolve-account (bank + 10 digits -> account holder name); the server
// re-checks the shape only (10 digits, bank present, name present). The
// name is display-only: the money goes to the account number, and
// ownership cannot be proven from the number alone.
//
// The saved account is prefilled as the recipient on the withdraw page,
// and can be replaced by running wallet setup again (the wizard skips
// the NIN and PIN steps when they are already done).
//
// Rate limit: 10 saves per hour per user (check_rate_limit, fail-closed
// 503 on a limiter outage), matching flutterwave-virtual-account-create.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (set by Supabase).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

class HttpError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError('Missing Authorization header', 401);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new HttpError('Unauthorized access', 401);

    // Fail-closed per-user rate limit (10/hour). Saving a bank account is
    // a rare action; a retry loop must not hammer the database.
    try {
      const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
        p_user_id: user.id,
        p_fn: 'save-payout-bank',
        p_limit: 10,
        p_window_minutes: 60,
      });
      if (rlError) throw rlError;
      if (rlData !== true) {
        return json({ success: false, error: 'Too many attempts. Please try again later.' }, 429);
      }
    } catch (e) {
      console.error('[save-payout-bank] rate-limit check failed:', e);
      return json({ success: false, error: 'Saving is temporarily unavailable. Please try again shortly.' }, 503);
    }

    const body = await req.json().catch(() => ({}));
    const bankCode = String(body?.bankCode ?? '').trim();
    const bankName = String(body?.bankName ?? '').trim();
    const accountNumber = String(body?.accountNumber ?? '').trim();
    const accountName = String(body?.accountName ?? '').trim();
    if (!bankCode || !bankName) throw new HttpError('Select a bank first', 400);
    if (!/^\d{10}$/.test(accountNumber)) {
      throw new HttpError('Enter a valid 10-digit account number', 400);
    }
    if (!accountName) throw new HttpError('We could not verify this account. Check the bank and account number.', 400);

    const { data: updated, error: updateError } = await supabase
      .from('wallets')
      .update({
        payout_bank_code: bankCode,
        payout_bank_name: bankName,
        payout_account_number: accountNumber,
        payout_account_name: accountName,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', user.id)
      .select('id');
    if (updateError) throw updateError;
    if (!updated || updated.length === 0) {
      throw new HttpError('Wallet not found. Open your wallet first.', 400);
    }

    return json({ success: true });
  } catch (e: any) {
    console.error('[save-payout-bank] error:', e?.message ?? e);
    const status = e instanceof HttpError ? e.status : 400;
    return json({ success: false, error: e?.message ?? 'Could not save your bank account' }, status);
  }
});
