-- supabase_notes/revoke-public-function-execute.sql
--
-- ChatGPT weekly security review, Low: several REVOKE ... FROM anon,
-- authenticated lines don't remove the default PUBLIC grant, so anon
-- still holds EXECUTE on the function. process_monnify_funding is only
-- safe because of its internal role check.
--
-- Verified 2026-12-04 against the clone (HEAD c3279a2):
-- process-monnify-funding.sql:83 still revokes only from anon,
-- authenticated, so PUBLIC — and therefore anon — still holds EXECUTE.
-- Every other function revoke line in supabase_notes/ already revokes
-- from public (spot-checked: cancel_escrow_refund, create_escrow_hold,
-- initiate_withdrawal, record_pin_attempt, the PIN lock functions,
-- check_rate_limit, refund_failed_withdrawal, settle_wallet).
-- One known remainder lives OUTSIDE this file and is not fixed here:
-- handover-codes.sql:135 revokes get_or_create_handover_code only from
-- anon (audit C-L1) — that file belongs to the handover track.
--
-- Deliberately NOT touched:
--   * the read RPCs (feed_products, search_products, search_suggestions,
--     match_similar_products, popular_searches, product_engagement):
--     no revoke lines by design — they are the app's public read paths.
--   * get_own_profile / get_counterparty_contact /
--     get_or_create_admin_thread: granted to authenticated by design,
--     and each body rejects anon internally (auth.uid() checks / the
--     is_admin check), so the PUBLIC default grants nothing usable.
--   * the trigger functions (prevent_privilege_escalation,
--     prevent_late_message_edit): not meaningfully callable via RPC.
--   * settle_wallet: covered by settle-wallet-null-fix.sql (revoke from
--     public, grant to authenticated).
--
-- RUN: paste into the Supabase SQL editor and run as postgres. Idempotent
-- — safe to re-run. Then run the verification query at the bottom.
revoke execute on function public.process_monnify_funding(text, numeric, text, jsonb) from public;
grant execute on function public.process_monnify_funding(text, numeric, text, jsonb) to service_role;

-- ======================================================================
-- Verification — run this after the revoke above.
--
-- Expected: anon can_execute = false, authenticated can_execute = false,
-- service_role can_execute = true.
-- ======================================================================
select
  r.role_name,
  has_function_privilege(r.role_name, 'public.process_monnify_funding(text, numeric, text, jsonb)', 'EXECUTE') as can_execute
from (values ('anon'), ('authenticated'), ('service_role')) as r(role_name)
order by r.role_name;
