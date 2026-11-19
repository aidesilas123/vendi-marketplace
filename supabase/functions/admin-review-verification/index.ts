// supabase/functions/admin-review-verification/index.ts
//
// Admin-only review of student verification applications.
//
// POST { verification_id, decision: 'approve' | 'reject' | 'revoke',
//        rejection_code?, admin_note? } with the admin's JWT. Requires
// users.is_admin = true for the caller (verify_jwt is OFF in config.toml
// by design — the function does its own getUser + is_admin check, same
// pattern as resolve-dispute and admin-review-listing).
//   'approve' — pending → approved AND users.is_verified = true. Both
//     flips are required: the badge is driven by users.is_verified, not
//     by the verifications row, so flipping only the row leaves the badge
//     off. The users table has a trigger guard allowing is_verified
//     changes only by the service role — this function is the only path
//     that can award the badge.
//   'reject' — pending → stopped (the app maps DB 'stopped' to its
//     rejected screen) with rejection_code ('blurry' | 'expired' |
//     'mismatched_name' | 'other') and admin_notes. The note is stored
//     with a [code] prefix (e.g. "[blurry] text is unreadable") because
//     the app parses that prefix as a fallback; the rejection_code column
//     is also set, which the app prefers. A rejected applicant retries
//     free — charge-verification-fee re-files a stopped row as pending
//     without charging again.
//   'revoke' — approved → stopped with rejection_code 'other' and a
//     [revoked] note, AND users.is_verified = false. The badge lasts
//     until revoked; revoking returns the applicant to the rejected
//     screen so they can re-apply (free, fee already paid).
// Only a pending application can be approved/rejected, and only an
// approved one can be revoked. The conditional update (.eq('status',
// ...)) makes a double-tap — or two admins reviewing the same
// application — safe: the second call finds no row and is told the
// application was already reviewed. If the users.is_verified flip fails
// after the row flip, the row is reverted so the two never disagree.
// A push (send-push, type 'verification', service-role only) tells the
// applicant the outcome; a failed push never fails the review — the
// decision is already recorded and the app reads the row directly.
//
// SCAFFOLDING: run `npx supabase functions new admin-review-verification`
// first, then replace the generated index.ts with this file (no deno.json
// is shipped here — the user scaffolds functions with the CLI).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const supabase = createClient(supabaseUrl, supabaseKey);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

const REJECTION_CODES = ['blurry', 'expired', 'mismatched_name', 'other'] as const;
type RejectionCode = (typeof REJECTION_CODES)[number];

const REJECTION_TITLES: Record<RejectionCode, string> = {
  blurry: 'Photo was blurry',
  expired: 'Document expired',
  mismatched_name: "Name doesn't match",
  other: "Didn't meet guidelines",
};

/** Sends a verification push via send-push (server-to-server, same
 * pattern as monnify-webhook's sendWalletPush). Never throws — a failed
 * push must not fail the review: the decision is already recorded and
 * the app reads the row directly. */
async function sendVerificationPush(userId: string, title: string, body: string) {
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/send-push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${supabaseKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, type: 'verification', title, body, route: '/verification' }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      console.warn('[admin-review-verification] push failed:', res.status, (await res.text().catch(() => '')).slice(0, 200));
    }
  } catch (e) {
    console.warn('[admin-review-verification] push threw:', e);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    // Admin-only: the caller's users row must have is_admin = true.
    const { data: caller, error: callerError } = await supabase
      .from('users')
      .select('is_admin')
      .eq('id', user.id)
      .maybeSingle();
    if (callerError || !caller?.is_admin) {
      return json({ ok: false, error: 'Admin access required' }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const verificationId = String(body?.verification_id ?? '');
    const decision = String(body?.decision ?? '');
    const note = String(body?.admin_note ?? '').trim();
    let rejectionCode = String(body?.rejection_code ?? 'other').trim().toLowerCase();
    if (!REJECTION_CODES.includes(rejectionCode as RejectionCode)) rejectionCode = 'other';
    if (!verificationId) throw new Error('verification_id is required');
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'revoke') {
      throw new Error("decision must be 'approve', 'reject' or 'revoke'");
    }

    const { data: application, error: loadError } = await supabase
      .from('verifications')
      .select('id, user_id, status')
      .eq('id', verificationId)
      .maybeSingle();
    if (loadError || !application) throw new Error('Verification application not found');
    if (!application.user_id) throw new Error('Verification application has no applicant');

    const nowIso = new Date().toISOString();

    if (decision === 'approve') {
      if (application.status !== 'pending') {
        return json({ ok: false, error: `This application is ${application.status}, not waiting for review.` }, 409);
      }
      // 1) CLAIM the row first (pending → approved). A second admin (or a
      //    double-tap) reviewing the same application aborts here.
      const { data: claimed, error: claimError } = await supabase
        .from('verifications')
        .update({ status: 'approved', rejection_code: null, admin_notes: null, updated_at: nowIso })
        .eq('id', application.id)
        .eq('status', 'pending')
        .select('id');
      if (claimError) throw new Error(`Failed to approve application: ${claimError.message}`);
      if (!claimed || claimed.length === 0) {
        return json({ ok: false, error: 'This application was already reviewed.' }, 409);
      }
      // 2) Award the badge. If this fails, revert the row so the two
      //    never disagree — an approved row with no badge (or a badge
      //    with no approved row) must not exist.
      const { error: badgeError } = await supabase
        .from('users')
        .update({ is_verified: true })
        .eq('id', application.user_id);
      if (badgeError) {
        await supabase
          .from('verifications')
          .update({ status: 'pending', updated_at: nowIso })
          .eq('id', application.id);
        throw new Error(`Failed to award the badge: ${badgeError.message}`);
      }
      await sendVerificationPush(
        application.user_id,
        'Verification approved',
        'Your Verified Student badge is now live.'
      );
      return json({ ok: true, verification_id: application.id, status: 'approved', is_verified: true });
    }

    if (decision === 'reject') {
      if (application.status !== 'pending') {
        return json({ ok: false, error: `This application is ${application.status}, not waiting for review.` }, 409);
      }
      const code = rejectionCode as RejectionCode;
      const adminNotes = note ? `[${code}] ${note}` : `[${code}]`;
      const { data: updated, error: updateError } = await supabase
        .from('verifications')
        .update({ status: 'stopped', rejection_code: code, admin_notes: adminNotes, updated_at: nowIso })
        .eq('id', application.id)
        .eq('status', 'pending')
        .select('id');
      if (updateError) throw new Error(`Failed to reject application: ${updateError.message}`);
      if (!updated || updated.length === 0) {
        return json({ ok: false, error: 'This application was already reviewed.' }, 409);
      }
      await sendVerificationPush(
        application.user_id,
        'Verification not approved',
        `${REJECTION_TITLES[code]} — you can re-apply for free.`
      );
      return json({ ok: true, verification_id: application.id, status: 'stopped', rejection_code: code });
    }

    // 'revoke': an approved application goes back to stopped and the
    // badge comes off, so the applicant sees the rejected screen and can
    // re-apply for free (fee already paid).
    if (application.status !== 'approved') {
      return json({ ok: false, error: `Only an approved verification can be revoked (this one is ${application.status}).` }, 409);
    }
    const adminNotes = note ? `[revoked] ${note}` : '[revoked]';
    const { data: revoked, error: revokeError } = await supabase
      .from('verifications')
      .update({ status: 'stopped', rejection_code: 'other', admin_notes: adminNotes, updated_at: nowIso })
      .eq('id', application.id)
      .eq('status', 'approved')
      .select('id');
    if (revokeError) throw new Error(`Failed to revoke verification: ${revokeError.message}`);
    if (!revoked || revoked.length === 0) {
      return json({ ok: false, error: 'This verification was already changed.' }, 409);
    }
    const { error: badgeError } = await supabase
      .from('users')
      .update({ is_verified: false })
      .eq('id', application.user_id);
    if (badgeError) {
      await supabase
        .from('verifications')
        .update({ status: 'approved', rejection_code: null, admin_notes: null, updated_at: nowIso })
        .eq('id', application.id);
      throw new Error(`Failed to remove the badge: ${badgeError.message}`);
    }
    await sendVerificationPush(
      application.user_id,
      'Verification revoked',
      'Your Verified Student badge was removed. You can re-apply for free.'
    );
    return json({ ok: true, verification_id: application.id, status: 'stopped', is_verified: false });
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Review failed';
    console.error('[admin-review-verification]', message);
    return json({ ok: false, error: message }, 400);
  }
});
