// supabase/functions/broadcast/index.ts
//
// Broadcast a message to Vendi users: a bell row for every recipient
// plus a push to every stored FCM token.
//
// TWO CALLERS, TWO AUTH PATHS (verify_jwt = false in config.toml —
// the function does its own auth, same pattern as resolve-dispute):
//   1. Admin dashboard (browser): the admin's JWT in the Authorization
//      header. getUser() + users.is_admin = true, 403 otherwise. The
//      dashboard never holds BROADCAST_SECRET — the bundle is public.
//   2. Supabase dashboard / server-to-server: { secret } in the body,
//      matching BROADCAST_SECRET. No Authorization header at all.
//
// Deploy: npx supabase functions deploy broadcast
// New secret: BROADCAST_SECRET = any password you make up (you'll pass
// it with each dashboard invoke).
// (FIREBASE_SERVICE_ACCOUNT is already set — secrets are shared across
// functions.)
//
// SEND from the Supabase dashboard: Edge Functions -> broadcast ->
// Invoke, body:
//   { "title": "Hello Vendi", "body": "New feature is live!", "route": "/", "secret": "<BROADCAST_SECRET>" }
//
// SEND from the admin dashboard: same body minus `secret`, plus an
// optional `institution` (a lowercase university id, e.g. "abu") to
// reach only that institution's users. Omit it (or pass "all") to reach
// every Vendi user.
//
// Writes a bell row for every recipient who has not opted out, then
// pushes to every stored FCM token, then deletes dead tokens. Push and
// bell rows both respect notification_preferences master/announcement
// opt-outs (opt-outs are computed before any bell row is written).
// Every broadcast writes one row to public.admin_audit_log
// (action 'broadcast.send').

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

// N-L8: constant-time string comparison. No early return on a length
// mismatch and no trimming: the loop runs over the longer length and
// the length difference is folded into the result, so the time taken
// does not reveal where (or whether) the strings differ. (Same shape
// as the helper in monnify-webhook, minus that helper's early return.)
function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const ac = i < a.length ? a.charCodeAt(i) : 0;
    const bc = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ac ^ bc;
  }
  return diff === 0;
}

// N-L8: length caps on the broadcast body. A broadcast goes to every
// user, so an unbounded title/body is a stored-payload and push-size
// problem, not just a cosmetic one.
const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 2000;
const MAX_ROUTE_LENGTH = 500;
const MAX_INSTITUTION_LENGTH = 64;

// N-L8: route allowlist. The app deep-links a notification tap
// straight into router.push (src/lib/push.ts), so a stored route is
// code the app will navigate to. Only the paths the app actually
// pushes are allowed (verified by grep over src/ and
// supabase/functions/): feed, wallet, verification, reviews,
// questions, chats / order / dispute (with ?ref=), product (with
// ?id=). Anything else is rejected — a broadcast never needs a new
// route without an app change to handle it.
const ALLOWED_ROUTES: Record<string, string[]> = {
  '/': [],
  '/wallet': [],
  '/verification': [],
  '/reviews': [],
  '/questions': [],
  '/chats': ['ref', 'seller'],
  '/order': ['ref'],
  '/dispute': ['ref'],
  '/product': ['id'],
};

/** Validate a broadcast route against the allowlist; returns the
 * normalised route, or null when it is not an allowed route. */
function validateRoute(raw: unknown): string | null {
  const route = typeof raw === 'string' ? raw : '';
  if (route === '') return '/';
  if (route.length > MAX_ROUTE_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(route, 'https://vendi.local');
  } catch {
    return null;
  }
  // No host, no protocol-relative, no fragment: a route is a path on
  // this app only.
  if (parsed.protocol !== 'https:' || parsed.host !== 'vendi.local') return null;
  if (parsed.hash) return null;
  const allowedParams = ALLOWED_ROUTES[parsed.pathname];
  if (!allowedParams) return null;
  for (const key of parsed.searchParams.keys()) {
    if (!allowedParams.includes(key)) return null;
  }
  return parsed.pathname + parsed.search;
}

const b64url = (bytes: Uint8Array | string) => {
  const bin = typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

async function getAccessToken(sa: any): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const pem = sa.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\n/g, '');
  const raw = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', raw, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  const assertion = `${unsigned}.${b64url(sig)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${assertion}`,
  });
  const json = await res.json();
  if (!json.access_token) throw new Error('OAuth failed: ' + JSON.stringify(json));
  return json.access_token;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  try {
    const { title, body, route, secret, institution } = await req.json();

    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    // Auth — JWT branch first (admin dashboard). A present Authorization
    // header means a dashboard caller: it must be an admin, and the
    // secret is NOT accepted as a fallback for that caller.
    // adminId is the admin to attribute the audit row to. The secret
    // branch has no calling admin, so it is resolved to the first admin
    // (the "admin team") below, the same pattern admin-nudge-dispute
    // uses for its internal caller.
    let adminId: string | null = null;
    const authHeader = req.headers.get('Authorization');
    if (authHeader) {
      const { data: { user }, error: authError } = await supabase.auth.getUser(
        authHeader.replace('Bearer ', '')
      );
      if (authError || !user) return json({ error: 'unauthorized' }, 401);
      const { data: caller, error: callerError } = await supabase
        .from('users')
        .select('is_admin')
        .eq('id', user.id)
        .maybeSingle();
      if (callerError || !caller?.is_admin) {
        return json({ error: 'Admin access required' }, 403);
      }
      adminId = user.id;
    } else {
      // Secret branch (Supabase dashboard / server-to-server).
      // N-L8: constant-time comparison of the supplied secret against
      // BROADCAST_SECRET — no plain !==, no trim, no length early-out
      // (see constantTimeEqual above). An unset secret never matches.
      const expectedSecret = Deno.env.get('BROADCAST_SECRET') ?? '';
      if (!secret || !expectedSecret || !constantTimeEqual(String(secret), expectedSecret)) {
        return json({ error: 'unauthorized' }, 401);
      }
    }

    // N-L8: length caps + route allowlist, validated before anything
    // is stored or sent.
    if (!title || typeof title !== 'string') return json({ error: 'title required' }, 400);
    if (title.length > MAX_TITLE_LENGTH) return json({ error: `title must be at most ${MAX_TITLE_LENGTH} characters` }, 400);
    const bodyText = typeof body === 'string' ? body : '';
    if (bodyText.length > MAX_BODY_LENGTH) return json({ error: `body must be at most ${MAX_BODY_LENGTH} characters` }, 400);
    const routeText = validateRoute(route);
    if (routeText === null) return json({ error: 'route is not an allowed broadcast route' }, 400);
    const institutionRaw = typeof institution === 'string' ? institution : '';
    if (institutionRaw.length > MAX_INSTITUTION_LENGTH) return json({ error: 'institution is too long' }, 400);

    const sa = JSON.parse(Deno.env.get('FIREBASE_SERVICE_ACCOUNT') || 'null');
    if (!sa?.project_id) throw new Error('FIREBASE_SERVICE_ACCOUNT secret missing');

    // N-L8: audit row on every broadcast (public.admin_audit_log —
    // supabase_notes/admin-audit-log.sql). Best-effort: a failed audit
    // write is logged loudly but never blocks delivery, and the
    // broadcast has already happened by the time it is written.
    const writeAudit = async (details: Record<string, unknown>) => {
      try {
        let auditAdminId = adminId;
        if (!auditAdminId) {
          const { data: admin } = await supabase
            .from('users')
            .select('id')
            .eq('is_admin', true)
            .limit(1)
            .maybeSingle();
          auditAdminId = admin?.id ?? null;
        }
        if (!auditAdminId) {
          console.error('[broadcast] audit skipped: no admin user found');
          return;
        }
        const { error } = await supabase.from('admin_audit_log').insert({
          admin_id: auditAdminId,
          action: 'broadcast.send',
          target_type: 'broadcast',
          target_id: null,
          details,
        });
        if (error) console.error('[broadcast] audit insert failed:', error.message);
      } catch (e) {
        console.error('[broadcast] audit insert threw:', e);
      }
    };

    // Institution scope: a lowercase university id (e.g. "abu") limits
    // recipients to that institution's users. Empty or "all" = everyone.
    // users.university_id is stored lowercase.
    const institutionId = String(institution ?? '').trim().toLowerCase();
    const scoped = institutionId !== '' && institutionId !== 'all';

    // 1. Recipients in scope.
    let usersQuery = supabase.from('users').select('id');
    if (scoped) usersQuery = usersQuery.eq('university_id', institutionId);
    const { data: users } = await usersQuery;
    const userIds = (users ?? []).map((u: any) => u.id);

    // 2. N-L8: opt-outs are computed BEFORE any bell row is written.
    // Previously the bell rows went in first and the preferences were
    // only read afterwards for the push — so a user who turned off
    // announcements still got the bell row. Now an opted-out user gets
    // neither a bell row nor a push.
    const { data: prefRows } = await supabase
      .from('notification_preferences')
      .select('user_id, master, announcement');
    const blocked = new Set(
      (prefRows ?? [])
        .filter((p: any) => p.master === false || p.announcement === false)
        .map((p: any) => p.user_id)
    );
    const recipientIds = userIds.filter((uid: string) => !blocked.has(uid));

    // 3. Bell rows for the recipients who did not opt out (even those
    //    who denied push permission).
    if (recipientIds.length) {
      await supabase.from('notifications').insert(
        recipientIds.map((uid: string) => ({
          user_id: uid,
          type: 'announcement',
          title,
          body: bodyText,
          route: routeText,
          data: {},
        }))
      );
    }

    // 4. Push to every stored token of the recipients (50 concurrent at
    //    a time), skipping users who disabled announcements.
    const { data: tokens } = await supabase.from('user_push_tokens').select('token, user_id');
    const recipientIdSet = new Set(recipientIds);
    const list = (tokens ?? []).filter(
      (t: any) => recipientIdSet.has(t.user_id)
    );
    if (!list.length) {
      await writeAudit({
        title, body: bodyText, route: routeText,
        institution: scoped ? institutionId : 'all',
        users: recipientIds.length, sent: 0, reason: 'no tokens',
        via: authHeader ? 'jwt' : 'secret',
      });
      return json({ sent: 0, users: recipientIds.length, reason: 'no tokens', institution: scoped ? institutionId : 'all' });
    }

    const accessToken = await getAccessToken(sa);
    let sent = 0;
    const dead: string[] = [];
    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50);
      const results = await Promise.all(
        chunk.map(async ({ token }: any) => {
          const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: {
                token,
                notification: { title, body: bodyText },
                data: { route: routeText },
              },
            }),
          });
          if (res.ok) return { token, ok: true as const };
          const err = await res.text();
          return { token, ok: false as const, dead: err.includes('UNREGISTERED') || err.includes('INVALID_ARGUMENT') };
        })
      );
      for (const r of results) {
        if (r.ok) sent++;
        else if (r.dead) dead.push(r.token);
      }
    }
    if (dead.length) await supabase.from('user_push_tokens').delete().in('token', dead);
    await writeAudit({
      title, body: bodyText, route: routeText,
      institution: scoped ? institutionId : 'all',
      users: recipientIds.length, sent, cleaned: dead.length,
      via: authHeader ? 'jwt' : 'secret',
    });
    return json({ sent, users: recipientIds.length, cleaned: dead.length, institution: scoped ? institutionId : 'all' });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
