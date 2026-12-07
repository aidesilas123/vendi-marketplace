-- supabase_notes/settle-wallet-refund-fix.sql
--
-- Audit round 2, High 3 (refunds held until settle): refunds are now
-- credited to pending_balance, not balance, with a refund row stamped
-- bucket 'pending', settled false, and available_at. But settle_wallet
-- as shipped only moves type 'credit' rows, so a pending refund row
-- (type 'refund') would sit in pending_balance forever and never
-- settle into balance.
--
-- What this does: replaces settle_wallet with an identical function
-- except the settle loop now moves both type 'credit' and type
-- 'refund' rows stamped bucket 'pending' and matured. Everything else
-- is unchanged: the NULL-safe owner check, the metadata validation
-- (bad rows are quarantined, never settled), the exactly-once settled
-- flag, and the over-credit assert. The only comment change is that
-- pending_balance now has two writers (release-escrow and refunds);
-- the assert still protects against over-crediting.
--
-- RUN: paste into the Supabase SQL editor and run as postgres. Idempotent
-- - safe to re-run (CREATE OR REPLACE + unconditional revoke/grant).
-- RUN ORDER: run wallet-pending-balance.sql first, then
-- settle-wallet-null-fix.sql, then this file - this file replaces the
-- settle_wallet defined there. This file MUST run before the round-2
-- flutterwave-checkout-reconcile and flutterwave-fee-reconcile are
-- deployed, or refunds credited to pending_balance will never settle.
-- PRECONDITION: the pending_balance column exists (wallet-pending-balance.sql).
create or replace function public.settle_wallet(p_wallet_id uuid)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid;
  v_pending numeric;
  v_moved numeric := 0;
  v_row record;
begin
  select user_id, pending_balance into v_owner, v_pending
    from public.wallets where id = p_wallet_id for update;
  if not found then
    return 0;
  end if;
  -- NULL-safe owner check: a NULL caller (anon) is distinct from any
  -- owner, so the check can never be skipped. A wrong owner is a loud
  -- error now, not a silent 0 - returning 0 hid both caller bugs and
  -- confused the app into thinking "nothing was due" (audit M-13).
  if v_owner is distinct from auth.uid() then
    raise exception 'settle_wallet: wallet % does not belong to the caller', p_wallet_id;
  end if;

  -- Validate the metadata BEFORE casting (audit M-13): one malformed
  -- row used to throw on (metadata->>'settled')::boolean or
  -- (metadata->>'available_at')::timestamptz and fail the WHOLE settle,
  -- bricking settlement for that wallet. Bad rows are now skipped
  -- (quarantined, never settled - see the query at the bottom) and the
  -- good rows still move. The guards below are the only casts in the
  -- loop: 'settled' must be 'true'/'false' (or absent), and
  -- 'available_at' must look like an ISO-8601 timestamp before it is
  -- cast. A row whose settled flag is some other string, or whose
  -- available_at is not a timestamp, is never touched here.
  --
  -- Round 2: the loop moves type 'credit' AND type 'refund' rows.
  -- Refunds are credited to pending_balance with bucket 'pending'
  -- (see flutterwave-checkout-reconcile refundRowMeta), so they must
  -- settle through this same path. A refund row that is not stamped
  -- bucket 'pending' or has no available_at is never moved here.
  for v_row in
    select id, amount
    from public.transactions
    where wallet_id = p_wallet_id
      and type in ('credit', 'refund')
      and status = 'successful'
      and (metadata->>'bucket') = 'pending'
      and (metadata->>'available_at') is not null
      and (metadata->>'available_at') ~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])([T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?)?$'
      and (metadata->>'available_at')::timestamptz <= now()
      and (metadata->>'settled' is null or (metadata->>'settled') in ('true', 'false'))
      and coalesce((metadata->>'settled')::boolean, false) = false
    order by created_at asc
    for update
  loop
    v_moved := v_moved + v_row.amount;
    update public.transactions
      set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{settled}', 'true'::jsonb)
      where id = v_row.id;
  end loop;

  if v_moved > 0 then
    -- The settled flag above guarantees each credit moves exactly once, and
    -- release-escrow and refunds are the writers to pending_balance, so
    -- v_moved can never exceed it - but that is an invariant, not a proof.
    -- Assert it before crediting (audit M-13): if the invariant ever
    -- breaks, the settle fails loudly instead of over-crediting the wallet.
    if v_moved > coalesce(v_pending, 0) then
      raise exception 'settle_wallet: tried to move % from a pending balance of % (wallet %)', v_moved, v_pending, p_wallet_id;
    end if;
    update public.wallets
      set balance = balance + v_moved,
          pending_balance = greatest(pending_balance - v_moved, 0),
          updated_at = now()
      where id = p_wallet_id;
  end if;

  return v_moved;
end;
$$;

-- Only logged-in users may execute it (anon held it before through the
-- default PUBLIC grant). The service role is not granted: no edge
-- function calls settle_wallet.
revoke execute on function public.settle_wallet(uuid) from public;
grant execute on function public.settle_wallet(uuid) to authenticated;

-- ======================================================================
-- Quarantine check - run this if a wallet settles less than expected.
-- Rows that look pending (bucket='pending', matured, not settled) but
-- were skipped because their metadata failed the validation above.
-- A row here means corrupt metadata, not a code bug: inspect it, fix or
-- discard the row by hand, and never hand-edit 'settled' to true without
-- moving the money.
-- ======================================================================
-- select id, wallet_id, amount, type, metadata
--   from public.transactions
--  where type in ('credit', 'refund')
--    and status = 'successful'
--    and (metadata->>'bucket') = 'pending'
--    and (metadata->>'settled' is not null and (metadata->>'settled') not in ('true', 'false')
--      or (metadata->>'available_at') is not null
--         and (metadata->>'available_at') !~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])([T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?)?$');
