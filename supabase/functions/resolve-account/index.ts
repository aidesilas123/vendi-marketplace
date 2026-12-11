// supabase/functions/resolve-account/index.ts
//
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

//
// Looks up the account holder's name for a bank + 10-digit account number.
// Monnify (default) uses its CURRENT endpoint (the old
// /api/v1/disbursements/account/validate was retired):
//   GET /api/v2/disbursements/account/validate?accountNumber=...&bankCode=...
// Flutterwave (when the request asks for provider 'flutterwave'):
//   POST /v3/accounts/resolve  { account_number, account_bank }
// Both paths return the same shape — { accountName } — so the frontend
// does not need to change.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const MONNIFY_BASE = Deno.env.get('MONNIFY_BASE_URL') ?? 'https://sandbox.monnify.com';
// Same proxy rule as process-withdrawal: when FLUTTERWAVE_PROXY_URL is set
// (the Oracle VM carrying the whitelisted static IP), the resolve call goes
// through it; otherwise it hits the Flutterwave API directly.
const FLUTTERWAVE_BASE =
  Deno.env.get('FLUTTERWAVE_PROXY_URL')?.trim() ||
  Deno.env.get('FLUTTERWAVE_BASE_URL')?.trim() ||
  'https://api.flutterwave.com';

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
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    // Only signed-in users
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError('Missing Authorization header', 401);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new HttpError('Unauthorized access', 401);

    // Rate limit check: 15 lookups per day per user (security-hardening.sql / rate-limit.sql)
    // N-L1: FAIL-CLOSED — a limiter error (or an RPC error, e.g. the
    // migration not yet run) is a 503, never an open door. An unlimited
    // account-name oracle must not be possible while the limiter is down.
    try {
      const { data: allowed, error: rlError } = await supabase.rpc('check_rate_limit', {
        p_user_id: user.id,
        p_fn: 'resolve-account',
        p_limit: 15,
        p_window_minutes: 1440,
      });
      if (rlError) throw rlError;
      if (allowed === false) {
        throw new HttpError('Daily account verification limit reached (15/day). Please try again tomorrow.', 429);
      }
    } catch (err: any) {
      if (err instanceof HttpError && err.status === 429) {
        throw err;
      }
      console.error('[resolve-account] Rate-limit check failed — failing closed:', err?.message || err);
      throw new HttpError('Account verification is temporarily unavailable. Please try again shortly.', 503);
    }

    const body = await req.json().catch(() => ({}));
    const accountNumber = String(body?.accountNumber ?? '').trim();
    const bankCode = String(body?.bankCode ?? '').trim();
    if (!/^\d{10}$/.test(accountNumber)) throw new HttpError('Enter a valid 10-digit account number');
    if (!bankCode) throw new HttpError('Select a bank first');
    // Payout provider: 'flutterwave' (default — the app only uses Flutterwave
    // now; Monnify code stays in the repo but is not called) or 'monnify'.
    // Anything else is rejected: an unknown provider must never fall through
    // to a default lookup path.
    const provider = String(body?.provider ?? 'flutterwave').trim().toLowerCase();
    if (provider !== 'monnify' && provider !== 'flutterwave') {
      throw new HttpError('Unknown account provider');
    }

    // Flutterwave branch: POST /v3/accounts/resolve with the secret key as
    // a Bearer token (no login call). Returns data.account_name.
    //
    // TEST MODE LIMIT (why a correct real account fails here): with a
    // test key (FLWSECK_TEST-...) Flutterwave only resolves its own
    // documented test accounts (Access Bank 044, 0690000031-0690000041).
    // A real account number — including a correct OPay number sent with
    // OPay's own Flutterwave code 999992 from the live bank list — is
    // refused with Flutterwave's "invalid account" error, even though
    // the number and the code are both right. That is a test-mode limit,
    // not a wrong number and not a wrong bank code: the same request
    // resolves real accounts once the live key is deployed. The failure
    // branch below says so plainly instead of passing Flutterwave's raw
    // message on as if the user mistyped something.
    if (provider === 'flutterwave') {
      const secretKey = Deno.env.get('FLUTTERWAVE_SECRET_KEY')?.trim();
      if (!secretKey) throw new HttpError('Account verification is not configured', 500);
      const isTestKey = secretKey.startsWith('FLWSECK_TEST-');

      const res = await fetch(`${FLUTTERWAVE_BASE}/v3/accounts/resolve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ account_number: accountNumber, account_bank: bankCode }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => null);

      if (!res.ok || data?.status !== 'success' || !data?.data?.account_name) {
        console.error('Flutterwave resolve failed:', res.status, JSON.stringify(data));
        const msg = String(data?.message ?? '');
        if (res.status >= 500) {
          throw new HttpError('Account verification is temporarily unavailable. Please try again.', 503);
        }
        // Test mode (see above): a real account can never resolve here,
        // however correct it is. Tell the user that — and give them the
        // documented test account to prove the flow — instead of the raw
        // "invalid account" message, which reads as their mistake.
        if (isTestKey) {
          throw new HttpError(
            'Test mode: Flutterwave can only verify its own test accounts right now, so your real account cannot be verified yet. To test this step, use Access Bank (044) with 0690000032. Your real account will verify once the app is live.',
            422,
          );
        }
        throw new HttpError(msg || 'We could not verify this account. Check the bank and account number.', 422);
      }

      return json({ accountName: String(data.data.account_name).trim() });
    }

    // Monnify login
    const apiKey = Deno.env.get('MONNIFY_API_KEY');
    const secretKey = Deno.env.get('MONNIFY_SECRET_KEY');
    if (!apiKey || !secretKey) throw new HttpError('Account verification is not configured', 500);

    const loginRes = await fetch(`${MONNIFY_BASE}/api/v1/auth/login`, {
      method: 'POST',
      headers: { Authorization: `Basic ${btoa(`${apiKey}:${secretKey}`)}` },
      signal: AbortSignal.timeout(15000),
    });
    const loginData = await loginRes.json().catch(() => null);
    if (!loginRes.ok || !loginData?.requestSuccessful) {
      console.error('Monnify login failed:', loginRes.status, JSON.stringify(loginData));
      throw new HttpError('Account verification is temporarily unavailable. Please try again.', 503);
    }
    const token = loginData.responseBody.accessToken as string;

    // Validate (v2)
    const url =
      `${MONNIFY_BASE}/api/v2/disbursements/account/validate` +
      `?accountNumber=${encodeURIComponent(accountNumber)}&bankCode=${encodeURIComponent(bankCode)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => null);

    if (!res.ok || !data?.requestSuccessful || !data?.responseBody?.accountName) {
      console.error('Monnify validate failed:', res.status, JSON.stringify(data));
      const msg = String(data?.responseMessage ?? '');
      if (/deprecated|migrate/i.test(msg) || res.status >= 500) {
        throw new HttpError('Account verification is temporarily unavailable. Please try again.', 503);
      }
      throw new HttpError(msg || 'We could not verify this account. Check the bank and account number.', 422);
    }

    return json({ accountName: String(data.responseBody.accountName).trim() });
  } catch (error: any) {
    console.error('Resolve account error:', error);
    const status = error instanceof HttpError ? error.status : 400;
    return json({ error: error?.message ?? 'Could not verify this account' }, status);
  }
});
