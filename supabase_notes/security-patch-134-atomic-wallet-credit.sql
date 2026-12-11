-- supabase_notes/security-patch-134-atomic-wallet-credit.sql
--
-- Security patch, findings 1 / 3 / 4 (wallet funding + permanent virtual
-- account credits). Finding 4 is the SQL half of the fix; findings 1 and
-- 3 live in the two updated edge functions in this same patch.
--
-- CORRECTED 2026-12-11 (security fix pack, file 01): the original version
-- of this file revoked execute only from public. Supabase default
-- privileges leave anon and authenticated with their own execute grants,
-- so both could still call this SECURITY DEFINER function and credit any
-- wallet with no payment verification. ChatGPT proved it live as anon
-- (rolled back). This corrected version revokes from public, anon and
-- authenticated, and adds a service_role check inside the function as a
-- second lock. Safe to re-run; re-running restores both locks.
--
-- What this adds:
--   1. public.credit_wallet_atomic(...) - ONE database transaction that
--      moves the wallet balance (or pending_balance) AND inserts the
--      credit ledger row together. Either both happen or neither does,
--      so a crash or timeout between the two can no longer leave a
--      wallet credit with no ledger row (or a ledger row with no
--      credit). Called only by the service role, from
--      flutterwave-wallet-fund-reconcile and
--      flutterwave-virtual-account-reconcile. It locks the wallet row
--      first, checks the wallet belongs to the user passed in, and
--      rejects a non-positive amount or an unknown bucket.
--   2. transactions_wallet_funding_credit_payment_ref_unique - a
--      partial unique index on metadata payment_reference for
--      type 'credit' rows of kind 'wallet_funding'. A retry can no
--      longer insert a second credit row for the same funding payment:
--      the duplicate insert fails with 23505 and the whole atomic
--      call rolls back, so the balance is untouched. The edge
--      functions treat 23505 + an existing credit row as
--      "already credited" instead of an error.
--      (Virtual-account credits are NOT covered here: they are guarded
--      by transactions_va_credit_flw_tx_unique on
--      flutterwave_transaction_id, created by Fix 2's
--      flutterwave-virtual-account.sql.)
--
-- RUN ORDER - this file MUST run before the two updated reconcile
-- functions in this patch are deployed, or the functions will call a
-- function that does not exist yet:
--   1. Fix 2's supabase_notes/flutterwave-virtual-account.sql
--      (already delivered; creates the VA credit index).
--   2. THIS file.
--   3. Deploy flutterwave-wallet-fund-reconcile and
--      flutterwave-virtual-account-reconcile from this patch.
--   4. Apply src/features/wallet/WalletDashboard.tsx from this patch.
-- Idempotent - safe to re-run (CREATE OR REPLACE + IF NOT EXISTS +
-- unconditional revoke/grant).
--
-- PRE-CHECK (run before this file; expect 0 rows): duplicate funding
-- credit rows for one payment would make the index creation fail.
--   select metadata->>'payment_reference' as payment_reference, count(*)
--     from public.transactions
--    where type = 'credit' and metadata->>'kind' = 'wallet_funding'
--    group by 1 having count(*) > 1;
-- If that returns rows, resolve them by hand first - do not just delete
-- one side without checking which credit the wallet balance reflects.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.

create or replace function public.credit_wallet_atomic(
  p_wallet_id uuid,
  p_user_id uuid,
  p_amount numeric,
  p_reference text,
  p_title text,
  p_metadata jsonb,
  p_bucket text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_owner uuid;
  v_credit_id uuid;
begin
  -- Second lock (2026-12-11): even if execute grants drift again, only
  -- the service role may credit a wallet. No client JWT, no anon call.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'credit_wallet_atomic: forbidden';
  end if;

  if p_amount is null or p_amount <= 0 then
    raise exception 'credit_wallet_atomic: amount must be positive';
  end if;
  if p_bucket not in ('balance', 'pending') then
    raise exception 'credit_wallet_atomic: bucket must be balance or pending';
  end if;
  if p_wallet_id is null or p_user_id is null
    or p_reference is null or length(trim(p_reference)) = 0 then
    raise exception 'credit_wallet_atomic: wallet, user and reference are required';
  end if;

  -- Lock the wallet row first, so concurrent credits for the same
  -- wallet serialise here instead of racing on the balance. Also
  -- proves the wallet belongs to the user the caller named: a caller
  -- bug can no longer credit the wrong user's wallet.
  select user_id into v_owner
    from public.wallets where id = p_wallet_id for update;
  if not found then
    raise exception 'credit_wallet_atomic: wallet % not found', p_wallet_id;
  end if;
  if v_owner is distinct from p_user_id then
    raise exception 'credit_wallet_atomic: wallet % does not belong to user %', p_wallet_id, p_user_id;
  end if;

  -- Balance move + ledger insert in ONE transaction: either both
  -- happen or neither does. A unique-violation on the credit row
  -- (duplicate payment_reference - see the index below) rolls the
  -- balance move back with it.
  if p_bucket = 'balance' then
    update public.wallets
      set balance = coalesce(balance, 0) + p_amount,
          updated_at = now()
      where id = p_wallet_id;
  else
    update public.wallets
      set pending_balance = coalesce(pending_balance, 0) + p_amount,
          updated_at = now()
      where id = p_wallet_id;
  end if;

  insert into public.transactions
    (user_id, wallet_id, type, status, amount, title, reference, metadata)
  values
    (p_user_id, p_wallet_id, 'credit', 'successful', p_amount, p_title,
     p_reference, coalesce(p_metadata, '{}'::jsonb))
  returning id into v_credit_id;

  return v_credit_id;
end;
$$;

-- Service role only: no edge function calls this with a user JWT, and
-- no client may ever call it directly. Revoke from public AND anon AND
-- authenticated - revoking from public alone leaves the Supabase
-- default grants to anon/authenticated in place (the 2026-12-11 hole).
revoke all on function public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text) to service_role;

-- One funding credit row per payment reference: a retry cannot
-- double-credit one wallet-funding payment. Partial: only wallet
-- funding credits - checkout, fee, escrow and virtual-account rows
-- are unaffected.
create unique index if not exists transactions_wallet_funding_credit_payment_ref_unique
  on public.transactions ((metadata->>'payment_reference'))
  where type = 'credit'
    and metadata->>'kind' = 'wallet_funding';

-- ======================================================================
-- Verification - run after this file.
--
-- Expected: anon can_execute = false, authenticated can_execute =
-- false, service_role can_execute = true; one row for the index.
-- ======================================================================
-- select
--   r.role_name,
--   has_function_privilege(r.role_name, 'public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text)', 'EXECUTE') as can_execute
-- from (values ('anon'), ('authenticated'), ('service_role')) as r(role_name)
-- order by r.role_name;
--
-- select indexname from pg_indexes
--  where schemaname = 'public'
--    and indexname = 'transactions_wallet_funding_credit_payment_ref_unique';
