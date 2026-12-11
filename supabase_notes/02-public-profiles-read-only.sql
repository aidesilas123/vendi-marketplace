-- supabase_notes/02-public-profiles-read-only.sql
--
-- Security fix pack 2026-12-11, step 2 of 5. Run after step 1.
--
-- Problem: public.public_profiles is a security_invoker = false view over
-- public.users. It is a simple updatable view. The repo SQL grants SELECT
-- to anon and authenticated, but it never revokes the INSERT, UPDATE and
-- DELETE privileges Supabase default privileges give client roles on a new
-- view. Because the view runs as its owner, writes through it bypass the
-- users table RLS. Anonymous update and delete were proved live in
-- rolled-back tests.
--
-- Fix: remove every table privilege from public, anon and authenticated,
-- then grant back SELECT only. This covers insert, update, delete,
-- truncate, references and trigger without dropping or recreating the
-- view, so the admin policies that depend on public_profiles stay intact.
--
-- The app only reads this view. Profile edits go through the users table
-- owner policy and get_own_profile(), not through public_profiles.
--
-- Note: is_admin remains readable in the view because the app uses it for
-- the Official Account badge and admin policies read it. That makes admin
-- accounts identifiable, which is a deliberate product trade-off to review
-- separately. This file closes the write and delete hole without breaking
-- those readers.
--
-- Idempotent. Run in the Supabase SQL editor as postgres.

revoke all privileges on table public.public_profiles
  from public, anon, authenticated;

grant select on table public.public_profiles
  to anon, authenticated;

-- ======================================================================
-- Verification. Expected for anon and authenticated:
--   can_select = true
--   can_insert = false
--   can_update = false
--   can_delete = false
--   can_truncate = false
--   can_references = false
--   can_trigger = false
-- service_role is shown for comparison and is not changed by this file.
-- ======================================================================
select
  r.role_name,
  has_table_privilege(r.role_name, 'public.public_profiles', 'SELECT') as can_select,
  has_table_privilege(r.role_name, 'public.public_profiles', 'INSERT') as can_insert,
  has_table_privilege(r.role_name, 'public.public_profiles', 'UPDATE') as can_update,
  has_table_privilege(r.role_name, 'public.public_profiles', 'DELETE') as can_delete,
  has_table_privilege(r.role_name, 'public.public_profiles', 'TRUNCATE') as can_truncate,
  has_table_privilege(r.role_name, 'public.public_profiles', 'REFERENCES') as can_references,
  has_table_privilege(r.role_name, 'public.public_profiles', 'TRIGGER') as can_trigger
from (values ('anon'), ('authenticated'), ('service_role')) as r(role_name)
order by r.role_name;

-- Explicit grant list. Expected client rows: anon SELECT and
-- authenticated SELECT only. No PUBLIC row, and no client write rows.
select
  grantee,
  privilege_type,
  is_grantable
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name = 'public_profiles'
order by grantee, privilege_type;
