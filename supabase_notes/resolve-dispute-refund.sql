-- supabase_notes/resolve-dispute-refund.sql
--
-- Atomic before-receipt dispute refund (ChatGPT audit, Medium: non-atomic
-- money moves). resolve-dispute used to claim the escrow, mark the dispute
-- resolved, credit the buyer, insert the refund row, restore the listing
-- and mark the escrow cancelled in separate calls. This RPC does all of it
-- in ONE database transaction: dispute resolved + escrow cancelled + credit
-- + refund row + listing restored, or none of it. A failure rolls
-- everything back, so an admin retry runs cleanly.
--
-- This RPC is ONLY for the before-receipt refund: the buyer never received
-- the item, so there is nothing to return and the refund pays out
-- immediately. The in-inspection 'refund' only records the decision
-- ('awaiting_return') and moves no money — it does not call this RPC, and
-- the money moves later in confirm-return.
--
-- Idempotency: the refund reference is deterministic (RFND-<transaction
-- reference>, same as the edge function uses today). If that refund row
-- already exists for this hold, the RPC returns it without moving money
-- again.
--
-- ASSUMPTION: disputes has resolved_by / resolved_at columns (same as the
-- edge function).
--
-- Run once in the Supabase SQL editor, then deploy resolve-dispute.
-- Re-runnable (CREATE OR REPLACE FUNCTION).

create or replace function public.resolve_dispute_refund(
  p_transaction_id uuid,
  p_admin_id uuid,
  p_admin_note text,
  p_refund_amount numeric,
  p_item_price numeric,
  p_buyer_fee numeric
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx public.transactions%rowtype;
  v_dispute_status text;
  v_expected_refund numeric;
  v_gateway_total numeric;
  v_refund_reference text;
  v_buyer_wallet_id uuid;
  v_refund_id uuid;
  v_existing jsonb;
begin
  if p_refund_amount is null or p_refund_amount <= 0 then
    raise exception 'Invalid refund amount';
  end if;
  if upper(p_refund_amount::text) in ('NAN', 'INFINITY', '-INFINITY') then
    raise exception 'Invalid refund amount';
  end if;
  if p_refund_amount <> round(p_refund_amount, 2) then
    raise exception 'Refund amount cannot exceed two decimal places';
  end if;
  if p_transaction_id is null or p_admin_id is null then
    raise exception 'Transaction and admin are required';
  end if;

  -- Lock the escrow row.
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

  v_refund_reference := 'RFND-' || v_tx.reference;

  -- Idempotency: this refund was already recorded for this hold.
  if v_tx.status = 'cancelled' then
    select to_jsonb(t) into v_existing
    from public.transactions t
    where t.reference = v_refund_reference
      and t.type = 'refund'
      and (t.metadata->>'original_ref') = v_tx.reference;
    if v_existing is not null then
      return jsonb_build_object('refund_id', v_existing->>'id', 'refund_ref', v_refund_reference, 'refund', p_refund_amount, 'duplicate', true);
    end if;
    raise exception 'This dispute has already been resolved';
  end if;
  if v_tx.status <> 'disputed' then
    raise exception 'Cannot resolve a transaction that is not disputed';
  end if;

  -- Before receipt ONLY: if the buyer confirmed receipt, the refund must
  -- go through the return flow (awaiting_return + confirm-return), never
  -- through this immediate path.
  if (v_tx.metadata->>'inspection_ends_at') is not null then
    raise exception 'Receipt was already confirmed — this refund must go through the item return flow';
  end if;

  -- M-16: FULL REFUND — item price + buyer fee + gateway fee. The
  -- terms promise the provider fee back in full (Vendi absorbs it), so
  -- gateway_total from the escrow metadata is part of the expected
  -- refund. Wallet-funded holds carry no gateway_total, so it falls
  -- back to 0 there and the refund is item price + buyer fee.
  v_gateway_total := coalesce((v_tx.metadata->>'gateway_total')::numeric, 0);
  v_expected_refund := coalesce((v_tx.metadata->>'item_price')::numeric, 0)
    + coalesce((v_tx.metadata->>'buyer_fee_paid')::numeric, 0)
    + v_gateway_total;
  if v_expected_refund is null or v_expected_refund <= 0 then
    raise exception 'This escrow has an invalid amount. Contact support.';
  end if;
  if v_expected_refund <> p_refund_amount then
    raise exception 'Refund amount does not match the escrow';
  end if;

  -- Lock the dispute row: it must still be open. Filtered by status
  -- (not just the ref): after a dismiss + re-raise, a ref can have two
  -- dispute rows (one resolved, one open), and an unfiltered select
  -- into would raise "more than one row".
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

  -- Lock the buyer wallet: it must exist (the hold was taken from it).
  select id into v_buyer_wallet_id
  from public.wallets
  where id = v_tx.wallet_id
  for update;
  if not found then
    raise exception 'Buyer wallet not found';
  end if;

  -- Dispute resolved + escrow cancelled + credit + refund row + listing
  -- restored, all in this one transaction.
  update public.disputes
  set status = 'resolved',
      resolved_by = p_admin_id,
      resolved_at = now(),
      updated_at = now(),
      admin_notes = case when nullif(p_admin_note, '') is not null then p_admin_note else admin_notes end
  where transaction_ref = v_tx.reference
    and status in ('open', 'under_review');

  update public.transactions
  set status = 'cancelled', updated_at = now()
  where id = v_tx.id;

  update public.wallets
  set balance = balance + p_refund_amount, updated_at = now()
  where id = v_tx.wallet_id;

  insert into public.transactions (wallet_id, user_id, amount, type, status, title, reference, product_id, seller_id, metadata)
  values (
    v_tx.wallet_id,
    v_tx.user_id,
    p_refund_amount,
    'refund',
    'successful',
    'Refund: ' || replace(coalesce(v_tx.title, ''), 'Escrow Hold: ', ''),
    v_refund_reference,
    v_tx.product_id,
    v_tx.seller_id,
    jsonb_build_object(
      'original_ref', v_tx.reference,
      'dispute_resolution', 'refund',
      'resolved_by', p_admin_id,
      'pre_confirm_refund', true,
      'gateway_fee_refunded', v_gateway_total
    )
  )
  returning id into v_refund_id;

  -- The item returns to sale.
  update public.products
  set status = 'ACTIVE'
  where id = v_tx.product_id;

  return jsonb_build_object('refund_id', v_refund_id, 'refund_ref', v_refund_reference, 'refund', p_refund_amount, 'duplicate', false);
end;
$$;

-- Only the service role (edge functions) may call it. Revoking from PUBLIC
-- as well: the default PUBLIC grant survives a revoke from anon/authenticated.
revoke all on function public.resolve_dispute_refund(uuid, uuid, text, numeric, numeric, numeric) from public, anon, authenticated;
grant execute on function public.resolve_dispute_refund(uuid, uuid, text, numeric, numeric, numeric) to service_role;
