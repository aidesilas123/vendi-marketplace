-- supabase_notes/resolve-dispute-dismiss.sql
--
-- Atomic dispute dismiss (audit H-08 / M-08). resolve-dispute used to
-- dismiss in two steps: update the dispute (conditional on open /
-- under_review), then update the transaction to 'pending' (conditional
-- on 'disputed'). If the second update failed, the rollback set the
-- dispute back with NO status guard — if a concurrent
-- resolve_dispute_release RPC had committed in between (paying the
-- seller), the rollback reopened a dispute on an already-released
-- escrow. The dismiss path also locked in the opposite order to the
-- RPCs (dispute row first, then hold row; the RPCs lock hold ->
-- dispute), so a concurrent dismiss + release could deadlock.
--
-- This RPC locks the hold row FIRST, then the dispute row (same order
-- as resolve_dispute_release / resolve_dispute_refund), and does
-- dispute-resolve + tx-resume in ONE database transaction. There is no
-- rollback path at all: a failure rolls everything back, so an admin
-- retry runs cleanly. Only 'open' / 'under_review' disputes can be
-- dismissed — an 'awaiting_return' dispute (refund already decided)
-- must go through confirm-return, not dismiss.
--
-- ASSUMPTION: disputes has resolved_by / resolved_at columns (same
-- assumption as the edge function and the other resolve RPCs).
--
-- Run once in the Supabase SQL editor, then deploy resolve-dispute
-- (it calls this RPC instead of doing the two-step dismiss itself).
-- Re-runnable (CREATE OR REPLACE FUNCTION).

create or replace function public.resolve_dispute_dismiss(
  p_transaction_id uuid,
  p_admin_id uuid,
  p_admin_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx public.transactions%rowtype;
  v_dispute_status text;
begin
  if p_transaction_id is null or p_admin_id is null then
    raise exception 'Transaction and admin are required';
  end if;

  -- Lock the escrow row FIRST, then the dispute row — the same order
  -- as the release/refund RPCs, so a concurrent dismiss + release
  -- cannot deadlock.
  select * into v_tx
  from public.transactions
  where id = p_transaction_id
  for update;
  if not found then
    raise exception 'Transaction not found';
  end if;
  if v_tx.type <> 'escrow_hold' then
    raise exception 'Transaction is not an escrow hold';
  end if;
  if v_tx.status <> 'disputed' then
    raise exception 'Cannot dismiss a dispute on a transaction that is not disputed';
  end if;

  select status into v_dispute_status
  from public.disputes
  where transaction_ref = v_tx.reference
    and status in ('open', 'under_review')
  for update;
  if not found then
    raise exception 'Dispute not found';
  end if;
  if v_dispute_status not in ('open', 'under_review') then
    raise exception 'This dispute has already been decided';
  end if;

  -- Dispute resolved + escrow resumed, in this one transaction.
  update public.disputes
  set status = 'resolved',
      resolved_by = p_admin_id,
      resolved_at = now(),
      updated_at = now(),
      admin_notes = case when nullif(p_admin_note, '') is not null then p_admin_note else admin_notes end
  where transaction_ref = v_tx.reference
    and status in ('open', 'under_review');

  update public.transactions
  set status = 'pending', updated_at = now()
  where id = v_tx.id;

  return jsonb_build_object('dismissed', true, 'transaction_ref', v_tx.reference, 'duplicate', false);
end;
$$;

-- Only the service role (edge functions) may call it. Revoking from PUBLIC
-- as well: the default PUBLIC grant survives a revoke from anon/authenticated.
revoke all on function public.resolve_dispute_dismiss(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.resolve_dispute_dismiss(uuid, uuid, text) to service_role;
