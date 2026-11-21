// supabase/functions/waitlist-join/index.ts
//
// Join the Vendi waitlist for an institution (ABU for now) and send a
// confirmation email. The form calls this instead of inserting directly,
// so the confirmation email is sent server-side in the same step.
//
// POST { email, institution } with the anon key (verify_jwt = true, the
// default — the anon key is a valid JWT). The row is inserted server-side
// with the service role, so it works even when the browser has a stale
// admin session (the direct anon insert failed with 401 "JWT expired"
// when a session had expired).
//
// Setup:
//   1. In Brevo, Settings → SMTP & API → API Keys, generate an API key
//      (this is NOT the SMTP key — the REST API needs its own key).
//   2. npx supabase secrets set BREVO_API_KEY=<the key>
//   3. npx supabase functions deploy waitlist-join
//   4. Run supabase_notes/waitlist.sql if the waitlist table does not
//      exist yet.
//
// Returns:
//   { success: true, already: false, emailSent: true } — new row,
//     confirmation email sent.
//   { success: true, already: false, emailSent: false } — new row, but
//     the email send failed (logged). The join still succeeded.
//   { success: true, already: true } — email already on the list for
//     this institution; no new row, no second email.
//   { success: false, error: 'invalid_email' } — bad email format.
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

/** Errors safe to show the user as-is (validation / business rules). */
class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// ABU only, written straight for Abusites — short and plain.
function confirmationHtml() {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>You're on the Vendi waitlist</title>
</head>
<body style="margin:0;padding:0;background-color:#fff7ed;font-family:'Plus Jakarta Sans',Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fff7ed;">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background-color:#ffffff;border-radius:16px;overflow:hidden;">
<tr><td style="background-color:#f97316;padding:28px 24px;text-align:center;">
<span style="font-size:28px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;">Vendi</span>
<p style="margin:6px 0 0;font-size:14px;color:#ffedd5;">Built by Abusites for Abusites</p>
</td></tr>
<tr><td style="padding:28px 24px;">
<h1 style="margin:0;font-size:22px;line-height:1.3;color:#111827;">You're on the waitlist!</h1>
<p style="margin:12px 0 0;font-size:15px;line-height:1.6;color:#374151;">You're now on the Vendi waitlist for ABU. We'll email you first when Vendi opens for Abusites.</p>
<p style="margin:12px 0 0;font-size:15px;line-height:1.6;color:#374151;">When it opens, download the app, verify as an ABU student, and start buying and selling safely on campus. Every order is protected by escrow — your money is held until you confirm the item.</p>
<p style="margin:20px 0 0;font-size:13px;line-height:1.6;color:#6b7280;">One email when we open. No spam, and we never share your address.</p>
</td></tr>
<tr><td style="padding:0 24px 24px;">
<p style="margin:0;font-size:13px;color:#9ca3af;">Vendi Marketplace</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

async function sendConfirmationEmail(email: string, institution: string) {
  const apiKey = Deno.env.get('BREVO_API_KEY');
  if (!apiKey) throw new Error('BREVO_API_KEY is not set');
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { name: 'Vendi Nigeria', email: 'abuvendi@gmail.com' },
      to: [{ email }],
      subject: `You're on the Vendi ABU waitlist`,
      htmlContent: confirmationHtml(),
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Brevo send failed (${res.status}): ${text.slice(0, 200)}`);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    if (req.method !== 'POST') throw new UserError('Method not allowed', 405);
    const body = await req.json().catch(() => ({}));
    const email = String(body.email ?? '').trim().toLowerCase();
    const institution = String(body.institution ?? '').trim().toLowerCase();
    if (!isValidEmail(email)) throw new UserError('invalid_email', 400);
    if (!institution) throw new UserError('institution is required', 400);

    const { error } = await supabase
      .from('waitlist')
      .insert({ email, institution });
    if (error) {
      // 23505 = unique (email, institution) — already on the list.
      if (error.code === '23505') return json({ success: true, already: true });
      console.error('[waitlist-join] insert failed', error);
      throw new Error('Insert failed');
    }

    let emailSent = true;
    try {
      await sendConfirmationEmail(email, institution);
    } catch (e) {
      // The join succeeded; a failed email must not turn it into an error.
      emailSent = false;
      console.error('[waitlist-join] confirmation email failed', e);
    }
    return json({ success: true, already: false, emailSent });
  } catch (e) {
    if (e instanceof UserError) return json({ success: false, error: e.message }, e.status);
    console.error('[waitlist-join]', e);
    return json({ success: false, error: 'Something went wrong — please try again.' }, 500);
  }
});
