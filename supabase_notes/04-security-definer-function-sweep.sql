-- supabase_notes/04-security-definer-function-sweep.sql
--
-- Security fix pack 2026-12-11, step 4 of 5. Run after step 3.
--
-- Problem: Supabase default privileges grant EXECUTE on new public-schema
-- functions to anon and authenticated, in addition to the Postgres PUBLIC
-- grant. Several repo SQL files revoked only from PUBLIC, or granted
-- service_role without revoking client roles. The advisor therefore flags
-- many SECURITY DEFINER functions as callable by anon or authenticated.
-- Some are intended public read RPCs. Some are authenticated helpers with
-- internal auth.uid() checks. The rest are server-only money, admin, PIN,
-- rate-limit or trigger functions and must not be client-callable.
--
-- This sweep classifies every SECURITY DEFINER function defined in repo
-- SQL, plus new_handover_code and prevent_late_message_edit because they
-- sit in the same helper and trigger surface. It only changes EXECUTE
-- grants and pins search_path. It does not change any function body.
--
-- Classification:
--   A. Public read RPCs. The app calls these logged out and logged in.
--      Keep anon and authenticated EXECUTE. Revoke PUBLIC, then grant the
--      two client roles explicitly so the intent is visible.
--   B. Authenticated helpers. The app calls these only with a user JWT and
--      each body checks auth.uid() or ownership. Revoke PUBLIC and anon.
--      Keep authenticated.
--   C. Server-only functions. Edge functions call these with the service
--      role, or another SECURITY DEFINER function calls them internally.
--      Revoke PUBLIC, anon and authenticated. Grant service_role only.
--   D. Trigger-only functions. No client calls these as RPCs. Revoke
--      PUBLIC, anon and authenticated. Grant service_role only. Trigger
--      firing does not need client EXECUTE.
--
-- Every signature is checked with to_regprocedure first. A missing optional
-- or old overload is skipped with a notice instead of failing the file.
-- That matters for live drift: the old 7-argument initiate_withdrawal and
-- old 9-argument feed_products may or may not still exist.
--
-- search_path is pinned to public, pg_catalog on every listed function that
-- exists. Repo definitions already use set search_path = public, except an
-- old settle_wallet definition that later files supersede. Pinning here
-- closes mutable-search-path drift for the known function set. The
-- diagnostic at the bottom lists any other live SECURITY DEFINER function
-- for review, including functions not defined in repo SQL.
--
-- Idempotent. Run in the Supabase SQL editor as postgres.

set search_path = public, pg_catalog;

-- ======================================================================
-- A. Public read RPCs: anon and authenticated keep EXECUTE.
-- Client evidence in src/:
--   feed_products, search_products, search_suggestions, popular_searches
--   and product_engagement are called from the feed and search UI, which
--   must work before login. The old feed_products overload is included
--   only if it still exists live.
-- ======================================================================
do $$
declare
  sig text;
  signatures text[] := array[
    'public.feed_products(uuid, text, text, text, integer, integer, numeric, numeric, boolean, integer)',
    'public.feed_products(uuid, text, text, text, integer, integer, numeric, numeric, boolean)',
    'public.search_products(text, text, integer, text, text, numeric, numeric, text)',
    'public.search_suggestions(text, text, integer, text)',
    'public.popular_searches(text, text, integer)',
    'public.product_engagement(uuid[])'
  ];
begin
  foreach sig in array signatures loop
    if to_regprocedure(sig) is null then
      raise notice 'Skipping missing public read function %', sig;
      continue;
    end if;
    execute format('alter function %s set search_path = public, pg_catalog', sig);
    execute format('revoke all on function %s from public', sig);
    execute format('grant execute on function %s to anon, authenticated, service_role', sig);
  end loop;
end;
$$;

-- ======================================================================
-- B. Authenticated helpers: authenticated keeps EXECUTE, anon does not.
-- Client evidence in src/:
--   settle_wallet from useWallet, get_own_profile from profile edit,
--   get_counterparty_contact and get_or_create_handover_code from order,
--   get_or_create_admin_thread from profile. Each body checks auth.uid(),
--   ownership, buyer status or admin status internally.
-- ======================================================================
do $$
declare
  sig text;
  signatures text[] := array[
    'public.settle_wallet(uuid)',
    'public.get_own_profile()',
    'public.get_counterparty_contact(text)',
    'public.get_or_create_admin_thread(uuid)',
    'public.get_or_create_handover_code(text)'
  ];
begin
  foreach sig in array signatures loop
    if to_regprocedure(sig) is null then
      raise notice 'Skipping missing authenticated helper %', sig;
      continue;
    end if;
    execute format('alter function %s set search_path = public, pg_catalog', sig);
    execute format('revoke all on function %s from public, anon', sig);
    execute format('grant execute on function %s to authenticated, service_role', sig);
  end loop;
end;
$$;

-- ======================================================================
-- C. Server-only functions: service_role only.
-- These move money, create or release escrow, resolve disputes, claim
-- withdrawals, enforce PIN locks, check rate limits, verify handover
-- codes, process provider funding, or read embeddings for visual search.
-- Edge functions call them with the service role key. match_similar_products
-- is in this group because only the visual-search edge function calls it,
-- after requiring a user JWT and applying its own rate limit. Direct
-- client calls would bypass that paid-embedding gate.
-- credit_wallet_atomic is repeated here so the sweep is complete even if
-- step 1 was run earlier and grants drifted again.
-- ======================================================================
do $$
declare
  sig text;
  signatures text[] := array[
    'public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text)',
    'public.cancel_escrow_refund(uuid, uuid, numeric, text, text, text, text)',
    'public.confirm_return_refund(uuid, uuid, text, numeric, text, text)',
    'public.create_escrow_hold(uuid, uuid, uuid, uuid, numeric, numeric, numeric, numeric, numeric, numeric, boolean, boolean, text, text)',
    'public.create_provider_escrow_hold(uuid, uuid, uuid, uuid, numeric, numeric, numeric, numeric, numeric, numeric, boolean, boolean, text, text, uuid, text, text, text, numeric, numeric, numeric, text)',
    'public.escalate_stale_disputes()',
    'public.increment_handover_attempts(uuid)',
    'public.verify_handover_code(uuid, text)',
    'public.new_handover_code()',
    'public.initiate_withdrawal(uuid, uuid, numeric, text, text, jsonb, text, numeric, numeric)',
    'public.initiate_withdrawal(uuid, uuid, numeric, text, text, jsonb, text)',
    'public.process_monnify_funding(text, numeric, text, jsonb)',
    'public.check_rate_limit(uuid, text, integer, integer)',
    'public.claim_withdrawals_for_reconciliation(uuid, text, integer, boolean)',
    'public.refund_failed_withdrawal(text, text[], text)',
    'public.release_escrow_payout(uuid, uuid, numeric, numeric, numeric, text, text, text, text)',
    'public.resolve_dispute_dismiss(uuid, uuid, text)',
    'public.resolve_dispute_refund(uuid, uuid, text, numeric, numeric, numeric)',
    'public.resolve_dispute_release(uuid, uuid, text, numeric, numeric, numeric, text, text, text)',
    'public.match_similar_products(vector, integer)',
    'public.record_pin_attempt(uuid)',
    'public.reset_pin_lockout(uuid)',
    'public.acquire_pin_verification_lock(uuid, uuid)',
    'public.release_pin_verification_lock(uuid, uuid)'
  ];
begin
  foreach sig in array signatures loop
    if to_regprocedure(sig) is null then
      raise notice 'Skipping missing server-only function %', sig;
      continue;
    end if;
    execute format('alter function %s set search_path = public, pg_catalog', sig);
    execute format('revoke all on function %s from public, anon, authenticated', sig);
    execute format('grant execute on function %s to service_role', sig);
  end loop;
end;
$$;

-- ======================================================================
-- D. Trigger-only functions: no client EXECUTE.
-- These guard privilege escalation, paid columns, message edits, contact
-- leaks, notification columns, push-token columns, search caps, review
-- integrity and university changes. They run because a trigger fires, not
-- because a client calls them.
-- ======================================================================
do $$
declare
  sig text;
  signatures text[] := array[
    'public.prevent_is_admin_insert()',
    'public.prevent_message_column_abuse()',
    'public.reject_off_platform_contact()',
    'public.prevent_products_paid_column_abuse()',
    'public.prevent_privilege_escalation()',
    'public.prevent_notification_column_abuse()',
    'public.prevent_notification_preferences_column_abuse()',
    'public.prevent_user_push_tokens_column_abuse()',
    'public.enforce_search_queries_cap()',
    'public.require_review_transaction()',
    'public.flag_reviews_on_refund()',
    'public.prevent_university_id_change()',
    'public.prevent_late_message_edit()'
  ];
begin
  foreach sig in array signatures loop
    if to_regprocedure(sig) is null then
      raise notice 'Skipping missing trigger function %', sig;
      continue;
    end if;
    execute format('alter function %s set search_path = public, pg_catalog', sig);
    execute format('revoke all on function %s from public, anon, authenticated', sig);
    execute format('grant execute on function %s to service_role', sig);
  end loop;
end;
$$;

-- ======================================================================
-- Diagnostic and verification, read-only.
--
-- Every live SECURITY DEFINER function in public, with its owner, identity
-- arguments, pinned config, explicit grantees and effective EXECUTE for
-- anon, authenticated and service_role.
--
-- Expected after this file:
--   * Group A public reads: anon true, authenticated true.
--   * Group B authenticated helpers: anon false, authenticated true.
--   * Groups C and D: anon false, authenticated false, service_role true.
--   * proconfig contains search_path=public, pg_catalog for every listed
--     repo function.
--   * Any live SECURITY DEFINER function not named in this file is drift
--     or dashboard-created code. Classify it before launch. Do not revoke
--     it blind if the app calls it, and do not leave it client-callable if
--     it moves money, reads private data or writes without an auth check.
-- ======================================================================
select
  n.nspname as schema_name,
  p.proname as function_name,
  pg_get_function_identity_arguments(p.oid) as identity_arguments,
  pg_get_userbyid(p.proowner) as owner_name,
  p.prosecdef as security_definer,
  p.proconfig as function_config,
  has_function_privilege('anon', p.oid, 'EXECUTE') as anon_can_execute,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_can_execute,
  has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_can_execute,
  coalesce(
    (
      select string_agg(
        distinct case when acl.grantee = 0 then 'PUBLIC' else grantee_role.rolname end,
        ', ' order by case when acl.grantee = 0 then 'PUBLIC' else grantee_role.rolname end
      )
      from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) as acl
      left join pg_roles grantee_role on grantee_role.oid = acl.grantee
      where acl.privilege_type = 'EXECUTE'
    ),
    ''
  ) as execute_grantees
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.prosecdef
order by p.proname, identity_arguments;
