-- supabase_notes/waitlist.sql
--
-- Waitlist signups from the per-institution landing pages (/abu
-- collects them while ABU is on break; other campuses join when their
-- landing pages go live). Run once in the Supabase SQL editor, if the
-- waitlist table does not exist yet.
--
-- DELIBERATELY DIFFERENT from the vendi-admin copy of this file: that
-- copy has an open anon INSERT policy ("the public form inserts
-- through the anon key"). This copy has NO client policies at all —
-- the form calls the waitlist-join edge function, which inserts with
-- the service role after validating the email, checking the
-- institution allowlist (abu only for now) and rate-limiting per IP
-- (audit M-26). An open anon INSERT would let anyone flood the table
-- and burn the Brevo quota with no check at all; the function is the
-- only write path.
--
--   * INSERT: no client policy — service role only (waitlist-join).
--   * SELECT: no client policy — not even admins read it from the
--     client. The admin dashboard reads the list through the service
--     role. An admin SELECT policy was considered and left out on
--     purpose: the waitlist is a pile of personal email addresses, and
--     a policy that any admin can read from the client is a wider
--     exposure than the dashboard's service-role read.
--   * UPDATE / DELETE: none.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- Verify after running: as anon, `insert into public.waitlist
-- (email, institution) values ('x@y.z', 'abu');` must fail and
-- `select * from public.waitlist;` must fail / return 0 rows; the /abu
-- form must still join (it goes through waitlist-join, service role).

create table if not exists public.waitlist (
  id uuid default gen_random_uuid() primary key,
  email text not null,
  institution text not null default 'abu',
  created_at timestamptz default now(),
  unique (email, institution)
);

alter table public.waitlist enable row level security;

-- No client policies on purpose (see the header). The drops below
-- remove any such policy live when this file is re-run — including the
-- open anon INSERT from the vendi-admin copy, if it was ever run
-- against this database.
drop policy if exists "waitlist_insert_public" on public.waitlist;
drop policy if exists "waitlist_insert_own" on public.waitlist;
drop policy if exists "waitlist_select_admin" on public.waitlist;
drop policy if exists "waitlist_select_own" on public.waitlist;
drop policy if exists "waitlist_update_own" on public.waitlist;
drop policy if exists "waitlist_delete_own" on public.waitlist;

-- No grants back on purpose. The service role bypasses RLS and is not
-- in the revoke list, so waitlist-join keeps writing exactly as before.
revoke all on public.waitlist from anon, authenticated;
