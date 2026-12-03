-- supabase_notes/revoke-is-admin-select.sql
--
-- ChatGPT weekly security review, Low: is_admin is readable by everyone,
-- so admin accounts can be listed.
--
-- What this does: column-level revoke of users.is_admin from anon and
-- authenticated, mirroring the internal_notes revoke pattern
-- (revoke-internal-notes-select.sql).
--
-- NOTE — DO NOT RUN THIS YET. The app reads users.is_admin directly
-- from the client in several places, and those reads break the moment
-- this runs:
--   * feed badges: src/app/page.tsx uses seller:users(... is_admin ...)
--     embedded joins;
--   * product page badge: src/app/product/page.tsx SELLER_JOIN;
--   * transactions page: src/app/transactions/page.tsx seller:users(...);
--   * chat partner badge: src/app/chats/page.tsx direct users select;
--   * profile admin check: src/app/profile/page.tsx
--     from('users').select('is_admin').
-- The public_profiles view (security_invoker = false, defined in
-- rls-policies.sql) already exposes is_admin and is NOT affected by this
-- revoke — move those reads to public_profiles first, then run this
-- file. Note the feed / product / transactions badges currently use
-- embedded seller:users(...) joins, which cannot embed a view, so they
-- need a separate public_profiles fetch. Edge functions are unaffected
-- (service role).
--
-- RUN: paste into the Supabase SQL editor and run as postgres, only
-- after the reads above have moved. Then run the verification query at
-- the bottom and check every value against the Expected list.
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
