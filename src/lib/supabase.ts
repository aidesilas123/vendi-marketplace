import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL as string;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY as string;

// PKCE flow for all auth links (signup confirmation, Google sign-in,
// password reset). Without this, supabase-js defaults to the implicit
// flow, which delivers the session tokens in the URL fragment
// (#access_token=...). AppShell deliberately drops the fragment on
// deep links (it is never copied into query params, so a crafted link
// cannot smuggle tokens into the app) — so an implicit confirmation
// link arrived at /auth/callback with nothing to exchange, and the
// callback showed "No sign-in found" and sent the user back to login.
// With PKCE, Supabase redirects with a ?code= instead, AppShell
// forwards the code, and /auth/callback exchanges it for a session —
// so tapping the confirmation link logs the user in and lands them
// on the dashboard (or /complete-profile for a first-time Google
// user), instead of making them sign in again with email + password.
// The code verifier lives in the app's localStorage from the signUp
// call, so the exchange works when the link is tapped on the same
// phone. If the verifier is gone (different device, storage cleared)
// the exchange fails and the callback falls back to login — the
// email is confirmed by then, so signing in with email + password
// still works.
export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    flowType: "pkce",
  },
});