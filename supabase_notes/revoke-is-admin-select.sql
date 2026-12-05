-- supabase_notes/revoke-is-admin-select.sql
--
-- ChatGPT weekly security review, Low: is_admin is readable by everyone,
-- so admin accounts can be listed.
--
-- What this does: column-level revoke of users.is_admin from anon and
-- authenticated, mirroring the internal_notes revoke pattern
-- (revoke-internal-notes-select.sql).
--
-- UPDATE 2026-12-04 — the "DO NOT RUN" note below is now STALE. The app
-- reads have moved to public_profiles (verified in the 2026-12-03 audit,
-- CG-L2: buy, product, profile, saved, transactions and chats pages all
-- read is_admin from public_profiles now; no remaining client-side
-- users.is_admin reads in src/), and this revoke was RUN LIVE on the
-- evening of 2026-12-03 (verification screenshots: users.is_admin
-- false/false for anon/authenticated, public_profiles true/true).
-- Re-running this file is a harmless no-op. Keep it as the record of
-- what was run, and re-run it after any database restore.
--
-- NOTE — the original warning, kept for history: before the reads
-- moved, the app read users.is_admin directly from the client in
-- several places, and those reads would have broken the moment this
-- ran. The public_profiles view (security_invoker = false, defined in
-- rls-policies.sql) already exposes is_admin and is NOT affected by this
-- revoke. Edge functions are unaffected (service role). One remaining
-- check before relying on the revoke: the admin dashboard (separate
-- vendi-admin repo) must have no remaining users.is_admin reads.
revoke select (is_admin) on public.users from anon, authenticated;

-- ======================================================================
-- Verification — run this after the revoke above and check every value.
--
-- Expected:
--   users.is_admin: anon and authenticated can_select = false
--   public_profiles.is_admin: anon and authenticated can_select = true
-- ======================================================================
select
  'users.is_admin' as column_name,
  r.role_name,
  has_column_privilege(r.role_name, 'public.users', 'is_admin', 'SELECT') as can_select
from (values ('anon'), ('authenticated')) as r(role_name)
union all
select
  'public_profiles.is_admin' as column_name,
  r.role_name,
  has_column_privilege(r.role_name, 'public.public_profiles', 'is_admin', 'SELECT') as can_select
from (values ('anon'), ('authenticated')) as r(role_name)
order by column_name, role_name;
