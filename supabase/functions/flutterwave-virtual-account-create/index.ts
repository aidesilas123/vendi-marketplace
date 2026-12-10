// supabase/functions/flutterwave-virtual-account-create/index.ts
//
// Creates the user's PERMANENT Flutterwave virtual account number —
// the account number shown on the wallet page, so the user can top up
// by bank transfer from any bank app, like a real wallet.
//
// WHY A SEPARATE FUNCTION (not inside create-wallet): a static
// (permanent) NGN virtual account REQUIRES the customer's BVN or NIN.
// Flutterwave docs, "Create a virtual account number": bvn is "only
// required when creating a static NGN virtual account"; nin is
// "required when creating a static virtual account. It can be used in
// place of the customer's bank verification number". And "NGN Virtual
// Accounts": "To create a static NGN Virtual Account, you need your
// customer's NIN or BVN." Vendi does not collect either at signup, so
// the number cannot be created automatically on wallet load — the user
// must type their BVN or NIN once, in the wallet page. That value lives
// only in this request: it is sent to Flutterwave and NEVER stored in
// the database, never logged, never returned.
//
// POST { bvn?: string, nin?: string } with the user JWT. Exactly one
// of the two, 11 digits.
// Returns { success, already?, account_number, bank_name, account_name }.
//
// The account NAME comes from the NIN (or BVN) holder, as returned by
// Flutterwave in the create response (data.account_name) — that name is
// the source of truth. It is stored on the wallet (account_name) AND on
// the user's profile (users.full_name, the display name — never the
// username), overwriting whatever name the account had. In test mode
// Flutterwave returns the mock name "CEO", so test accounts show "CEO";
// that is expected test-mode behaviour, not a bug. If Flutterwave ever
// returns no account_name, the signup name is kept as a fallback.
//
// Flutterwave: POST https://api.flutterwave.com/v3/virtual-account-numbers
//   { email, tx_ref, is_permanent: true, currency: 'NGN',
//     firstname, lastname, phonenumber?, narration, bvn | nin }
// No `amount`: a static account with no amount accepts any transfer
// amount (an amount would make Flutterwave auto-reverse underpayments).
// The tx_ref we pass (FLW-VA-...) is returned on EVERY transfer to the
// account, so it is the routing key: the webhook matches it to the
// wallet that stored it. Success response data: { response_code '02',
// account_number, bank_name, account_name (the NIN/BVN holder's name),
// order_ref, flw_ref, ... }.
//
// Claim-first: the tx_ref is stored on the wallet BEFORE the
// Flutterwave call, so two concurrent taps cannot create two accounts
// at Flutterwave. A retry after a crash reuses the claimed tx_ref.
//
// Env: FLUTTERWAVE_SECRET_KEY, FLUTTERWAVE_BASE_URL (defaults to
// https://api.flutterwave.com; the key itself selects test vs live).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const FLUTTERWAVE_BASE =
  Deno.env.get('FLUTTERWAVE_BASE_URL') ?? 'https://api.flutterwave.com';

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

function flutterwaveSecret(): string {
  const key = Deno.env.get('FLUTTERWAVE_SECRET_KEY') ?? '';
  if (!key) throw new Error('Flutterwave secret key is not configured');
  return key;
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

    // M-21 shape: fail-closed per-user rate limit (10/hour). Creating a
    // virtual account is a once-per-wallet action; a mistyped BVN/NIN
    // retry loop must not hammer Flutterwave. A limiter outage is a
    // 503, never an open door.
    try {
      const { data: rlData, error: rlError } = await supabase.rpc('check_rate_limit', {
        p_user_id: user.id,
        p_fn: 'flutterwave-virtual-account-create',
        p_limit: 10,
        p_window_minutes: 60,
      });
      if (rlError) throw rlError;
      if (rlData !== true) {
        return json({ success: false, error: 'Too many attempts. Please try again later.' }, 429);
      }
    } catch (e) {
      console.error('[flutterwave-virtual-account-create] rate-limit check failed:', e);
      return json({ success: false, error: 'Account creation is temporarily unavailable. Please try again shortly.' }, 503);
    }

    // Exactly one of BVN / NIN, 11 digits. Non-digits (spaces, dashes)
    // are stripped first, so "1234 5678 901" still works. The value is
    // used once below and never stored or logged.
    const body = await req.json().catch(() => ({}));
    const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
    const bvn = digits(body?.bvn);
    const nin = digits(body?.nin);
    if ((bvn && nin) || (!bvn && !nin)) {
      throw new HttpError('Enter your BVN or your NIN (not both)', 400);
    }
    const idValue = bvn || nin;
    const idKind = bvn ? 'bvn' : 'nin';
    if (!/^\d{11}$/.test(idValue)) {
      throw new HttpError(`Your ${idKind.toUpperCase()} must be 11 digits`, 400);
    }

    // The wallet must exist (the wallet page creates it on first load).
    const { data: wallet, error: walletError } = await supabase
      .from('wallets')
      .select('id, user_id, virtual_account_number, bank_name, account_name, virtual_account_ref')
      .eq('user_id', user.id)
      .maybeSingle();
    if (walletError || !wallet) throw new HttpError('Wallet not found. Open your wallet first.', 400);

    // Already has a number: return it. No second Flutterwave call, no
    // second account — creating again would strand the first one.
    if (wallet.virtual_account_number) {
      return json({
        success: true,
        already: true,
        account_number: wallet.virtual_account_number,
        bank_name: wallet.bank_name,
        account_name: wallet.account_name,
      });
    }

    // Claim-first: store our routing tx_ref on the wallet BEFORE
    // calling Flutterwave, so a concurrent second tap cannot create a
    // second account. A previous run that crashed after claiming but
    // before storing the number leaves virtual_account_ref set with no
    // number — reuse that ref, so the retry completes the same account
    // instead of opening another one.
    let txRef = String(wallet.virtual_account_ref ?? '');
    if (!txRef) {
      txRef = `FLW-VA-${crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
      const { data: claimed } = await supabase
        .from('wallets')
        .update({ virtual_account_ref: txRef })
        .eq('id', wallet.id)
        .is('virtual_account_number', null)
        .is('virtual_account_ref', null)
        .select('id');
      if (!claimed || claimed.length === 0) {
        // Another run claimed (or finished) while we worked. Hand back
        // whatever it stored instead of creating a second account.
        const { data: fresh } = await supabase
          .from('wallets')
          .select('virtual_account_number, bank_name, account_name, virtual_account_ref')
          .eq('id', wallet.id)
          .single();
        if (fresh?.virtual_account_number) {
          return json({
            success: true,
            already: true,
            account_number: fresh.virtual_account_number,
            bank_name: fresh.bank_name,
            account_name: fresh.account_name,
          });
        }
        if (fresh?.virtual_account_ref) {
          txRef = String(fresh.virtual_account_ref);
        } else {
          throw new HttpError('Your account number is being created. Please try again in a moment.', 409);
        }
      }
    }

    // Customer details for Flutterwave come from the profile the user
    // already gave at signup — never from the request body.
    const { data: profile } = await supabase
      .from('users')
      .select('full_name, whatsapp')
      .eq('id', user.id)
      .maybeSingle();
    const fullName = String(profile?.full_name || user.email || 'Vendi user').trim();
    const nameParts = fullName.split(/\s+/).filter(Boolean);
    const firstname = nameParts[0] ?? 'Vendi';
    const lastname = nameParts.slice(1).join(' ') || 'User';
    const phonenumber = String(profile?.whatsapp ?? '').replace(/\D/g, '') || undefined;

    // Create the static (permanent) virtual account. No `amount`: any
    // transfer amount is accepted. The BVN/NIN goes out in this one
    // call only — it is not written to any table, and no log line below
    // ever prints it.
    const flwRes = await fetch(`${FLUTTERWAVE_BASE}/v3/virtual-account-numbers`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${flutterwaveSecret()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: user.email ?? '',
        tx_ref: txRef,
        is_permanent: true,
        currency: 'NGN',
        firstname,
        lastname,
        ...(phonenumber ? { phonenumber } : {}),
        narration: fullName,
        ...(idKind === 'bvn' ? { bvn: idValue } : { nin: idValue }),
      }),
      signal: AbortSignal.timeout(30000),
    });
    const flwData = await flwRes.json().catch(() => ({}));
    const flw = flwData?.data ?? {};
    if (!flwRes.ok || flwData?.status !== 'success' || !flw.account_number) {
      // A 400 here is usually Flutterwave refusing the BVN/NIN (wrong
      // digits, or a BVN that does not match the name/email). Surface
      // Flutterwave's own message when it has one; never the id value.
      console.error('[flutterwave-virtual-account-create] Flutterwave refused the request:', flwRes.status, String(flwData?.message ?? '').slice(0, 200));
      const message = String(flwData?.message ?? '');
      throw new HttpError(
        message
          ? `Flutterwave could not create the account number: ${message}`
          : 'Flutterwave could not create the account number. Check your BVN/NIN and try again.',
        400,
      );
    }

    // Store everything in one update, keyed on the claimed tx_ref. If
    // this fails, the account exists at Flutterwave under this tx_ref
    // and the retry reuses the claim (see above) instead of opening a
    // second account. The account NAME is the NIN holder's name as
    // returned by Flutterwave (data.account_name) — see above — not the
    // signup name.
    const accountNumber = String(flw.account_number);
    const bankName = String(flw.bank_name ?? '');
    const orderRef = flw.order_ref != null ? String(flw.order_ref) : null;
    const ninName = String(flw.account_name ?? '').trim();
    const accountName = ninName || fullName;
    const { error: saveError } = await supabase
      .from('wallets')
      .update({
        virtual_account_number: accountNumber,
        bank_name: bankName || null,
        account_name: accountName,
        virtual_account_order_ref: orderRef,
        updated_at: new Date().toISOString(),
      })
      .eq('id', wallet.id)
      .eq('virtual_account_ref', txRef);
    if (saveError) {
      console.error('[flutterwave-virtual-account-create] could not save the account number for', txRef, ':', saveError);
      throw new HttpError('The account number was created but could not be saved. Please try again — your next attempt reuses the same request.', 500);
    }

    // The NIN name becomes the name on the Vendi account too
    // (users.full_name — the display name, never username), overwriting
    // whatever name the account had. Service role, so no RLS block.
    // Best-effort on purpose: the account number is already saved above,
    // so a profile-write failure must not fail this request — it is
    // logged, and the name still shows on the wallet card from the
    // response below. Skipped when the name is unchanged (e.g. no
    // account_name came back and the signup name was kept).
    if (accountName !== fullName) {
      const { error: nameError } = await supabase
        .from('users')
        .update({ full_name: accountName })
        .eq('id', user.id);
      if (nameError) {
        console.error('[flutterwave-virtual-account-create] could not save the NIN name to users for', user.id, ':', nameError);
      }
    }

    console.log('[flutterwave-virtual-account-create] created virtual account for wallet', wallet.id, 'tx_ref', txRef);
    return json({ success: true, account_number: accountNumber, bank_name: bankName, account_name: accountName });
  } catch (e: any) {
    console.error('[flutterwave-virtual-account-create] error:', e?.message ?? e);
    const status = e instanceof HttpError ? e.status : 400;
    return json({ success: false, error: e?.message ?? 'Could not create the account number' }, status);
  }
});
