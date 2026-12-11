-- supabase_notes/reconcile-claim-processing.sql
--
-- Extends the withdrawal reconciliation claim so the sweep also picks up
-- MANUAL payouts (status 'processing').
--
-- WHY: the manual CSV export flips an exported withdrawal from 'pending'
-- to 'processing' so the next export skips it. But the old claim RPC only
-- selected status = 'pending', so a 'processing' withdrawal was never
-- checked again — if the transfer.completed webhook was missed, the money
-- sat in 'processing' forever with no backstop. This version claims both
-- 'pending' and 'processing' rows, so the sweep checks an exported
-- withdrawal by reference against Flutterwave and flips it to successful
-- (paid) or back to pending (failed, so it appears in the next export).
--
-- It also returns the row's status and metadata, which the old version did
-- not. The reconcile function needs both:
--   * status: a 'processing' row that FAILED must flip back to 'pending'
--     (it can be re-exported), never be refunded — refunding it would pay
--     the user twice if the transfer then completes. A 'pending' row that
--     FAILED is refunded, as before. Without the status the function
--     cannot tell them apart.
--   * metadata: the provider (flutterwave vs monnify) and the stored
--     flutterwave_transfer_id. Without it the function defaulted every
--     row to Monnify and never used the Flutterwave by-reference lookup.
--
-- The return type changes (two new columns), so CREATE OR REPLACE cannot
-- do it — the old function is dropped first, then created. The revoke /
-- grant at the end is the same as before (service_role only).
--
-- Run once in the SQL editor, BEFORE deploying the updated
-- reconcile-withdrawals function (the new function reads the status and
-- metadata columns this returns). Safe to re-run.

-- The old partial index only covered 'pending'. Replace it with one that
-- covers both statuses the sweep now claims.
drop index if exists public.idx_withdrawals_reconcile_due;
create index if not exists idx_withdrawals_reconcile_due
on public.transactions (reconcile_checked_at, created_at)
where type = 'debit'
  and status in ('pending', 'processing')
  and reference like 'VENDI-%'
  and metadata->>'transaction_kind' = 'withdrawal';

-- Drop first: the return type changes (status + metadata added), and
-- CREATE OR REPLACE cannot change a function's return type.
drop function if exists public.claim_withdrawals_for_reconciliation(uuid, text, integer, boolean);

-- Claims up to p_limit withdrawals that are due for a check, and stamps
-- them as checked (so the next run moves on to the next batch).
-- A withdrawal is due when it has never been checked, or when it was last
-- checked more than 5 minutes ago (30 seconds for a forced check of one
-- specific reference by its owner). Only withdrawals older than 5 minutes
-- are eligible at all (a fresh pending withdrawal is still being settled
-- by the webhook, not stale). FOR UPDATE SKIP LOCKED means two overlapping
-- runs never claim the same row.
--
-- Both 'pending' (automated / not yet exported) and 'processing'
-- (exported to the manual CSV, awaiting the Flutterwave transfer) are
-- claimed. The caller decides what each outcome means from the returned
-- status: 'processing' + FAILED flips back to 'pending'; 'pending' +
-- FAILED is refunded.
create function public.claim_withdrawals_for_reconciliation(
  p_user_id uuid default null,
  p_reference text default null,
  p_limit integer default 20,
  p_force boolean default false
)
returns table (
  id uuid,
  reference text,
  amount numeric,
  created_at timestamptz,
  status text,
  metadata jsonb
)
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 20 then
    raise exception 'Invalid reconciliation batch size';
  end if;

  -- A forced check is allowed only for one authenticated user's
  -- explicitly requested reference.
  if p_force and (p_user_id is null or p_reference is null) then
    raise exception 'Invalid forced reconciliation request';
  end if;

  if p_reference is not null and p_reference not like 'VENDI-%' then
    raise exception 'Invalid withdrawal reference';
  end if;

  return query
  with candidates as (
    select t.id
    from public.transactions as t
    where t.type = 'debit'
      and t.status in ('pending', 'processing')
      and t.reference like 'VENDI-%'
      and t.metadata->>'transaction_kind' = 'withdrawal'
      and t.created_at <= clock_timestamp() - interval '5 minutes'
      and (p_user_id is null or t.user_id = p_user_id)
      and (p_reference is null or t.reference = p_reference)
      and (
        (
          p_force
          and (
            t.reconcile_checked_at is null
            or t.reconcile_checked_at <= clock_timestamp() - interval '30 seconds'
          )
        )
        or
        (
          not p_force
          and (
            t.reconcile_checked_at is null
            or t.reconcile_checked_at <= clock_timestamp() - interval '5 minutes'
          )
        )
      )
    order by
      t.reconcile_checked_at asc nulls first,
      t.created_at asc
    limit p_limit
    for update of t skip locked
  ),
  claimed as (
    update public.transactions as t
    set reconcile_checked_at = clock_timestamp()
    from candidates as c
    where t.id = c.id
      and t.status in ('pending', 'processing')
    returning t.id, t.reference, t.amount, t.created_at, t.status, t.metadata
  )
  select
    claimed.id,
    claimed.reference,
    claimed.amount,
    claimed.created_at,
    claimed.status,
    claimed.metadata
  from claimed;
end;
$$;

revoke all on function public.claim_withdrawals_for_reconciliation(uuid, text, integer, boolean) from public, anon, authenticated;
grant execute on function public.claim_withdrawals_for_reconciliation(uuid, text, integer, boolean) to service_role;
