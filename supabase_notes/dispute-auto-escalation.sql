-- supabase_notes/dispute-auto-escalation.sql
--
-- Auto-escalation for stale disputes (audit round 2, MEDIUM).
--
-- WHY: a dispute freezes the escrow money (transaction status
-- 'disputed') and nothing moves until an admin decides. If a dispute
-- sits open with no admin looking at it, the buyer and the seller are
-- both stuck with no path forward - the seller in particular had no
-- way to raise the case at all before raise-dispute was extended.
-- Escalation does not move money and does not change the dispute
-- status: it only flags the case so an admin sees it.
--
-- ESCALATION_AFTER_DAYS: 7
--   A dispute in status 'open' or 'under_review' whose created_at is
--   more than 7 days old and which has never been escalated is stale.
--   7 days is the threshold: long enough for a normal admin review
--   cycle, short enough that a stuck escrow does not sit for weeks.
--   Change the constant below (the interval in both the function and
--   the view) if the threshold ever changes - keep the two in sync.
--
-- WHAT THIS FILE DOES:
--   1. Adds disputes.raised_by ('buyer' | 'seller', default 'buyer')
--      if it is missing. Old rows predate the column and were all
--      buyer-raised, so the default is correct for them. The extended
--      raise-dispute edge function writes this column, so RUN THIS
--      FILE BEFORE deploying that function, or its INSERT will fail.
--   2. Adds disputes.escalated_at (timestamptz, null = never
--      escalated) if it is missing. This is the escalation flag: a
--      timestamp, not a boolean, so the admin can see WHEN the case
--      was escalated. Setting it is the whole escalation action.
--   3. Creates public.escalate_stale_disputes(): flags every stale
--      open/under_review dispute (escalated_at = now()) and returns
--      how many rows it flagged. Idempotent: a second call flags
--      nothing, because escalated_at is already set. It changes no
--      status, moves no money, and touches no other column except
--      updated_at.
--   4. Creates public.stale_disputes_for_review: a read-only view of
--      the same stale set, for the admin dashboard to list without
--      calling the function. It is a plain view over the live table,
--      so it always reflects the current 7-day threshold.
--
-- WHAT IT DOES NOT DO:
--   * It does NOT invent a new cron job. The function is called by
--     the EXISTING dispute-reminder-sweep edge function (every 6
--     hours, see dispute-flow-schedule.sql), which already runs on a
--     schedule and already nudges on stuck disputes. The call is
--     included in this batch (see the updated
--     supabase/functions/dispute-reminder-sweep/index.ts); it can
--     also be run by an admin action or a manual SQL call. The
--     function is service-role only, so the sweep (service role) can
--     call it and no client can.
--   * It does NOT escalate 'awaiting_return' disputes. Those are
--     already decided (refund approved, waiting for the item to come
--     back) and the reminder sweep already nudges them after 24
--     hours; flagging them here would double-count a case that is
--     waiting on the seller, not on the admin.
--   * It does NOT escalate 'resolved' or 'withdrawn' disputes: they
--     are terminal and need no review.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- Idempotent - safe to re-run (ADD COLUMN IF NOT EXISTS, CREATE OR
-- REPLACE FUNCTION, CREATE OR REPLACE VIEW, unconditional revoke /
-- grant).
-- VERIFY after running:
--   select * from public.stale_disputes_for_review;
-- must list only open/under_review disputes older than 7 days.
--   select public.escalate_stale_disputes();
-- must return the count of rows it flagged; running it again must
-- return 0. Check one flagged row: its escalated_at is set, its
-- status is unchanged, and no money moved.

-- Escalation threshold, in days. Keep the interval in the function
-- and the view below in sync with this number.
-- ESCALATION_AFTER_DAYS = 7

-- 1. Who raised the dispute. Written by raise-dispute; default
-- 'buyer' covers every row raised before the column existed.
alter table public.disputes
  add column if not exists raised_by text not null default 'buyer'
  check (raised_by in ('buyer', 'seller'));

-- 2. Escalation flag: null until the case is escalated, then the time
-- it was escalated. No separate boolean column is needed.
alter table public.disputes
  add column if not exists escalated_at timestamptz;

-- 3. Flag stale disputes. SECURITY DEFINER so the function can update
-- the rows even though no client role has an UPDATE policy on
-- disputes; EXECUTE is granted to the service role only, so only
-- edge functions (the reminder sweep) and direct SQL can call it.
-- Returns the number of disputes flagged by this call.
create or replace function public.escalate_stale_disputes()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  -- Only open / under_review disputes older than 7 days that have
  -- never been escalated. The escalated_at IS NULL guard is what
  -- makes the call idempotent. Status is deliberately untouched:
  -- escalation is a flag for admin review, not a decision, and the
  -- money stays frozen until resolve-dispute decides.
  update public.disputes
  set escalated_at = now(),
      updated_at = now()
  where status in ('open', 'under_review')
    and escalated_at is null
    and created_at < now() - interval '7 days';

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke execute on function public.escalate_stale_disputes() from public, anon, authenticated;
grant execute on function public.escalate_stale_disputes() to service_role;

-- 4. Read-only view of the stale set, for the admin dashboard. Same
-- 7-day threshold and same statuses as the function. A dispute that
-- has already been escalated still shows here (escalated_at is set)
-- so the dashboard can list everything still waiting, escalated or
-- not; filter on escalated_at is null in the dashboard if only
-- never-escalated cases are wanted.
create or replace view public.stale_disputes_for_review as
  select
    id,
    transaction_ref,
    buyer_id,
    seller_id,
    product_id,
    reason,
    status,
    raised_by,
    created_at,
    updated_at,
    escalated_at
  from public.disputes
  where status in ('open', 'under_review')
    and created_at < now() - interval '7 days';

-- The view reads disputes, which has RLS with a party-only SELECT
-- policy; the service role (admin dashboard / edge functions)
-- bypasses RLS. No grant to anon / authenticated is added here on
-- purpose: a stale-dispute list is admin-only, and the parties
-- already see their own disputes through the party policy.
revoke all on public.stale_disputes_for_review from anon, authenticated;
