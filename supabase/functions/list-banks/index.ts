import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const MONNIFY_BASE = Deno.env.get('MONNIFY_BASE_URL') ?? 'https://sandbox.monnify.com';
// Same proxy rule as process-withdrawal: when FLUTTERWAVE_PROXY_URL is set
// (the Oracle VM carrying the whitelisted static IP), the bank list goes
// through it; otherwise it hits the Flutterwave API directly.
const FLUTTERWAVE_BASE =
  Deno.env.get('FLUTTERWAVE_PROXY_URL')?.trim() ||
  Deno.env.get('FLUTTERWAVE_BASE_URL')?.trim() ||
  'https://api.flutterwave.com';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // bank lists barely change; 6h per warm instance

// One cache per provider — the two lists are different sources and must
// never be served to each other.
let monnifyCache: { at: number; banks: { code: string; name: string }[] } | null = null;
let flutterwaveCache: { at: number; banks: { code: string; name: string }[] } | null = null;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    // Only signed-in Vendi users (protects your provider quota)
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    // N-L1 / M-27: fail-closed per-user rate limit (10/day). A limiter
    // outage is a 503, never an open door — the bank list is a provider
    // call that must not be hammered without a limit.
    let rlAllowed: boolean;
    try {
      const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
        p_user_id: user.id,
        p_fn: 'list-banks',
        p_limit: 10,
        p_window_minutes: 1440,
      });
      if (rlError) throw rlError;
      rlAllowed = rlData === true;
    } catch (e) {
      console.error('[list-banks] rate-limit check failed:', e);
      return json({ error: 'Bank list is temporarily unavailable. Please try again shortly.' }, 503);
    }
    if (!rlAllowed) {
      return json({ error: 'Daily bank list limit reached (10/day). Please try again tomorrow.' }, 429);
    }

    // Payout provider: 'flutterwave' (default — the app only uses Flutterwave
    // now; Monnify code stays in the repo but is not called) or 'monnify'.
    // Anything else is rejected: an unknown provider must never fall through
    // to a default bank list.
    const body = await req.json().catch(() => ({}));
    const provider = String(body?.provider ?? 'flutterwave').trim().toLowerCase();
    if (provider !== 'monnify' && provider !== 'flutterwave') {
      throw new Error('Unknown bank provider');
    }

    // Flutterwave branch: GET /v3/banks/NG with the secret key as a Bearer
    // token (no login call). The response is mapped to the same shape the
    // Monnify path returns ({ code, name }, deduped and sorted), so the
    // frontend does not need to change.
    if (provider === 'flutterwave') {
      if (flutterwaveCache && Date.now() - flutterwaveCache.at < CACHE_TTL_MS) {
        return json({ banks: flutterwaveCache.banks, cached: true });
      }

      const secretKey = Deno.env.get('FLUTTERWAVE_SECRET_KEY')?.trim();
      if (!secretKey) throw new Error('Bank list is not configured');

      const banksRes = await fetch(`${FLUTTERWAVE_BASE}/v3/banks/NG`, {
        headers: { Authorization: `Bearer ${secretKey}` },
        signal: AbortSignal.timeout(15000),
      });
      const banksData = await banksRes.json().catch(() => null);
      if (!banksRes.ok || banksData?.status !== 'success' || !Array.isArray(banksData?.data)) {
        throw new Error(banksData?.message || 'Could not load banks');
      }

      const seen = new Set<string>();
      const banks = (banksData.data as { name: string; code: string }[])
        .filter((b) => b?.name && b?.code && !seen.has(String(b.code)) && seen.add(String(b.code)))
        .map((b) => ({ code: String(b.code), name: String(b.name).trim() }))
        .sort((a, b) => a.name.localeCompare(b.name));

      flutterwaveCache = { at: Date.now(), banks };
      return json({ banks });
    }

    if (monnifyCache && Date.now() - monnifyCache.at < CACHE_TTL_MS) {
      return json({ banks: monnifyCache.banks, cached: true });
    }

    const base64Auth = btoa(`${Deno.env.get('MONNIFY_API_KEY')!}:${Deno.env.get('MONNIFY_SECRET_KEY')!}`);
    const loginRes = await fetch(`${MONNIFY_BASE}/api/v1/auth/login`, {
      method: 'POST',
      headers: { Authorization: `Basic ${base64Auth}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!loginRes.ok) throw new Error('Failed to connect to banking provider');
    const accessToken = (await loginRes.json()).responseBody.accessToken;

    const banksRes = await fetch(`${MONNIFY_BASE}/api/v1/banks`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15000),
    });
    const banksData = await banksRes.json();
    if (!banksData.requestSuccessful) {
      throw new Error(banksData.responseMessage || 'Could not load banks');
    }

    const seen = new Set<string>();
    const banks = (banksData.responseBody as { name: string; code: string }[])
      .filter((b) => b?.name && b?.code && !seen.has(b.code) && seen.add(b.code))
      .map((b) => ({ code: String(b.code), name: String(b.name).trim() }))
      .sort((a, b) => a.name.localeCompare(b.name));

    monnifyCache = { at: Date.now(), banks };
    return json({ banks });
  } catch (error: any) {
    console.error('List Banks Error:', error);
    return json({ error: error.message }, 400);
  }
});
