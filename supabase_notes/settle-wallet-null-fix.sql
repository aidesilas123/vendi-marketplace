-- supabase_notes/settle-wallet-null-fix.sql
--
-- ChatGPT weekly security review, Medium (settle_wallet NULL bug): if
-- auth.uid() is NULL, `v_owner <> auth.uid()` is not true, so the owner
-- check is skipped and an anonymous caller can settle any wallet. The
-- impact is small (it only moves already-matured funds), but the check
-- must be NULL-safe.
--
-- What this does (identical behavior apart from the fix):
--   * the owner check uses IS DISTINCT FROM, so a NULL caller never
--     passes it;
--   * the function sets search_path = public (the original did not);
--   * EXECUTE is revoked from PUBLIC and granted to authenticated only,
--     so anon cannot call it at all. The app (useWallet) calls it with
--     the owner's session; no edge function calls it.
--
-- The pending_balance column itself is NOT re-added here — it already
-- lives in wallet-pending-balance.sql. This file only replaces the
-- function and its grants.
--
-- RUN: paste into the Supabase SQL editor and run as postgres. Idempotent
-- — safe to re-run (CREATE OR REPLACE + unconditional revoke/grant).
-- RUN ORDER: run wallet-pending-balance.sql first (it creates the
-- pending_balance column), then this file — this file replaces the
-- settle_wallet defined there. Verify after running: settling your own
-- wallet from the app still works; calling it logged out must fail;
-- calling it for someone else's wallet must now RAISE (it used to
-- silently return 0); a wallet with one malformed pending row still
-- settles its good rows (see the quarantine query at the bottom).
-- PRECONDITION: none.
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
  -- error now, not a silent 0 — returning 0 hid both caller bugs and
  -- confused the app into thinking "nothing was due" (audit M-13).
  if v_owner is distinct from auth.uid() then
    raise exception 'settle_wallet: wallet % does not belong to the caller', p_wallet_id;
  end if;

  -- Validate the metadata BEFORE casting (audit M-13): one malformed
  -- row used to throw on (metadata->>'settled')::boolean or
  -- (metadata->>'available_at')::timestamptz and fail the WHOLE settle,
  -- bricking settlement for that wallet. Bad rows are now skipped
  -- (quarantined, never settled — see the query at the bottom) and the
  -- good rows still move. The guards below are the only casts in the
  -- loop: 'settled' must be 'true'/'false' (or absent), and
  -- 'available_at' must look like an ISO-8601 timestamp before it is
  -- cast. A row whose settled flag is some other string, or whose
  -- available_at is not a timestamp, is never touched here.
  for v_row in
    select id, amount
    from public.transactions
    where wallet_id = p_wallet_id
      and type = 'credit'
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
    -- release-escrow is the only writer to pending_balance, so v_moved can
    -- never exceed it — but that is an invariant, not a proof. Assert it
    -- before crediting (audit M-13): if the invariant ever breaks, the
    -- settle fails loudly instead of over-crediting the wallet.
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
-- Quarantine check — run this if a wallet settles less than expected.
-- Rows that look pending (bucket='pending', matured, not settled) but
-- were skipped because their metadata failed the validation above.
-- A row here means corrupt metadata, not a code bug: inspect it, fix or
-- discard the row by hand, and never hand-edit 'settled' to true without
-- moving the money.
-- ======================================================================
-- select id, wallet_id, amount, metadata
--   from public.transactions
--  where type = 'credit'
--    and status = 'successful'
--    and (metadata->>'bucket') = 'pending'
--    and (metadata->>'settled' is not null and (metadata->>'settled') not in ('true', 'false')
--      or (metadata->>'available_at') is not null
--         and (metadata->>'available_at') !~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])([T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?)?$');
