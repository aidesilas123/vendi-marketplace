-- supabase_notes/05-verification-and-drift-checks.sql
--
-- Security fix pack 2026-12-11, step 5 of 5. Run after steps 1 to 4.
--
-- Read-only verification and drift checks. This file changes nothing. It
-- gives one place to confirm the four fixes and to see remaining advisor
-- items that need a dashboard decision or a separate reviewed fix:
-- leaked-password protection, extensions in public, unknown SECURITY
-- DEFINER functions, mutable search_path, and leftover true policies.
--
-- Run in the Supabase SQL editor as postgres and review every result set.

-- 1. credit_wallet_atomic must be service_role only.
-- Expected: anon false, authenticated false, service_role true.
select
  'credit_wallet_atomic' as check_name,
  has_function_privilege('anon', 'public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text)', 'EXECUTE') as anon_can_execute,
  has_function_privilege('authenticated', 'public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text)', 'EXECUTE') as authenticated_can_execute,
  has_function_privilege('service_role', 'public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text)', 'EXECUTE') as service_role_can_execute;

-- 2. public_profiles must be read-only for client roles.
-- Expected: select true for anon and authenticated. Insert, update and
-- delete false for both.
select
  r.role_name,
  has_table_privilege(r.role_name, 'public.public_profiles', 'SELECT') as can_select,
  has_table_privilege(r.role_name, 'public.public_profiles', 'INSERT') as can_insert,
  has_table_privilege(r.role_name, 'public.public_profiles', 'UPDATE') as can_update,
  has_table_privilege(r.role_name, 'public.public_profiles', 'DELETE') as can_delete,
  has_table_privilege(r.role_name, 'public.public_profiles', 'TRUNCATE') as can_truncate
from (values ('anon'), ('authenticated')) as r(role_name)
order by r.role_name;

-- 3. No permissive true policy should remain on products or product_views
-- for client roles. Expected: zero rows.
select
  tablename,
  policyname,
  roles,
  cmd,
  qual,
  with_check
from pg_policies
where schemaname = 'public'
  and tablename in ('products', 'product_views')
  and permissive = 'PERMISSIVE'
  and roles && array['public', 'anon', 'authenticated']::name[]
  and (
    lower(regexp_replace(coalesce(qual, ''), '[[:space:]()]', '', 'g')) = 'true'
    or lower(regexp_replace(coalesce(with_check, ''), '[[:space:]()]', '', 'g')) = 'true'
  )
order by tablename, cmd, policyname;

-- 4. The named leftover policies must be gone. Expected: zero rows.
select tablename, policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public'
  and (
    (tablename = 'products' and policyname = 'Sellers update own listings')
    or (tablename = 'product_views' and policyname = 'Sellers can view their own analytics')
  )
order by tablename, policyname;

-- 5. Client-callable SECURITY DEFINER functions after the sweep.
-- Expected: only the public read RPCs for anon, plus the authenticated
-- helpers for authenticated. Any money, PIN, admin, rate-limit, handover
-- verification or trigger function in this list means step 4 did not cover
-- that live signature or a new function was added later.
select
  p.proname as function_name,
  pg_get_function_identity_arguments(p.oid) as identity_arguments,
  has_function_privilege('anon', p.oid, 'EXECUTE') as anon_can_execute,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_can_execute,
  has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_can_execute,
  p.proconfig as function_config
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.prosecdef
  and (
    has_function_privilege('anon', p.oid, 'EXECUTE')
    or has_function_privilege('authenticated', p.oid, 'EXECUTE')
  )
order by p.proname, identity_arguments;

-- 6. SECURITY DEFINER functions with no pinned search_path.
-- Expected: zero rows for repo functions after step 4. A row here is either
-- a live-only function or a function created after the sweep. Pin it only
-- after checking which schemas its body needs, especially extension types
-- and operators such as vector and pg_trgm.
select
  p.proname as function_name,
  pg_get_function_identity_arguments(p.oid) as identity_arguments,
  p.proconfig as function_config
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.prosecdef
  and not exists (
    select 1
    from unnest(coalesce(p.proconfig, array[]::text[])) as cfg(value)
    where cfg.value like 'search_path=%'
  )
order by p.proname, identity_arguments;

-- 7. Extensions installed in public. This is informational. Supabase
-- advisor flags extensions in public because their objects share the API
-- schema. Moving pgcrypto, pg_trgm or vector after functions and indexes
-- depend on them can break search, handover codes and visual search.
-- Do not move them as part of this pack. Record which extensions are in
-- public, then plan any move to an extensions schema as its own tested
-- migration with search_path updates.
select
  e.extname as extension_name,
  n.nspname as installed_schema,
  e.extversion as extension_version
from pg_extension e
join pg_namespace n on n.oid = e.extnamespace
order by e.extname;

-- 8. Sensitive-table policy drift review. Read-only.
-- Expected shape from repo SQL:
--   users: owner read/update paths only, no broad client write policy.
--   wallets: own-row SELECT only, no client INSERT/UPDATE/DELETE policy.
--   transactions: party SELECT only, no client INSERT/UPDATE/DELETE policy.
-- Any true policy or client write policy here needs a separate reviewed
-- fix. This pack does not change these tables blind.
select
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
from pg_policies
where schemaname = 'public'
  and tablename in ('users', 'wallets', 'transactions')
order by tablename, cmd, policyname;
