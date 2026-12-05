-- supabase_notes/admin-read-policies.sql
--
-- Admin read access for the tables the admin dashboard lists.
-- (Audit N-L11: this file was missing — admin-verifications.sql
-- references it, and there was no admin SELECT policy for
-- transactions / disputes / wallets at all.)
--
-- What this does: lets any admin (public_profiles.is_admin = true)
-- SELECT every row of verifications, transactions, disputes and
-- wallets. Writes stay privileged: there is deliberately NO client
-- INSERT / UPDATE / DELETE policy on any of these tables — approvals,
-- rejections, dispute resolves and payouts go through edge functions
-- with the service role. The admin check reads public_profiles, NOT
-- users: revoke-is-admin-select.sql (run live 2026-12-03) removed
-- SELECT on users.is_admin for anon/authenticated, so a policy
-- subquery on users.is_admin can no longer see the column and would
-- deny every admin read. public_profiles.is_admin is readable by
-- anon/authenticated (verified 2026-12-03).
--
-- SECTION 3 (verifications) is IDENTICAL to the policy in
-- admin-verifications.sql — if that file was already run live, this
-- section is a no-op. Run this file instead of that one from now on:
-- it is the canonical combined copy. admin-verifications.sql is kept
-- as a standalone fallback and needs no change.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- Idempotent — safe to re-run (DROP POLICY IF EXISTS). Verify after
-- running: as a logged-in admin the dashboard Verifications /
-- Transactions / Disputes / Payouts lists light up; as a non-admin
-- each list stays empty (the own-row policies still apply).

-- ======================================================================
-- 1. transactions — admin reads every deal (escrow / payout lists)
-- ======================================================================
drop policy if exists "transactions_select_admin" on public.transactions;
create policy "transactions_select_admin" on public.transactions
  for select
  to authenticated
  using (
    exists (
      select 1 from public.public_profiles p
      where p.id = auth.uid() and p.is_admin
    )
  );

-- ======================================================================
-- 2. disputes — admin reads every case (disputes list)
-- ======================================================================
drop policy if exists "disputes_select_admin" on public.disputes;
create policy "disputes_select_admin" on public.disputes
  for select
  to authenticated
  using (
    exists (
      select 1 from public.public_profiles p
      where p.id = auth.uid() and p.is_admin
    )
  );

-- ======================================================================
-- 3. verifications — admin reads every application (same policy as
--    admin-verifications.sql; run this file instead of that one)
-- ======================================================================
drop policy if exists "verifications_select_admin" on public.verifications;
create policy "verifications_select_admin" on public.verifications
  for select
  to authenticated
  using (
    exists (
      select 1 from public.public_profiles p
      where p.id = auth.uid() and p.is_admin
    )
  );

-- ======================================================================
-- 4. wallets — admin reads every wallet (payouts list)
-- ======================================================================
drop policy if exists "wallets_select_admin" on public.wallets;
create policy "wallets_select_admin" on public.wallets
  for select
  to authenticated
  using (
    exists (
      select 1 from public.public_profiles p
      where p.id = auth.uid() and p.is_admin
    )
  );

-- Grants: the policies above are useless without a SELECT grant to
-- authenticated. verifications / disputes already have one (via
-- revoke-sensitive-grants.sql); transactions / wallets have no grant
-- line in rls-policies.sql, so grant here to be explicit. The policies
-- (own-row OR admin) are what narrow the read, not the grant.
grant select on public.transactions to authenticated;
grant select on public.disputes to authenticated;
grant select on public.verifications to authenticated;
grant select on public.wallets to authenticated;
