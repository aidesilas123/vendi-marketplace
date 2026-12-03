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
-- PRECONDITION: none. Verify after running: settling your own wallet
-- from the app still works; calling it logged out must fail.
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
  -- owner, so the check can never be skipped.
  if v_owner is distinct from auth.uid() then
    return 0;
  end if;

  for v_row in
    select id, amount
    from public.transactions
    where wallet_id = p_wallet_id
      and type = 'credit'
      and status = 'successful'
      and (metadata->>'bucket') = 'pending'
      and (metadata->>'available_at') is not null
      and (metadata->>'available_at')::timestamptz <= now()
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
    -- never exceed it; the greatest() is only a safety net.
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
