-- supabase_notes/01-credit-wallet-atomic-lock.sql
--
-- Security fix pack 2026-12-11, step 1 of 5. Run FIRST.
--
-- Problem: credit_wallet_atomic is SECURITY DEFINER and credits a wallet
-- from caller-supplied wallet_id, user_id and amount. It does not verify
-- a payment and, before this file, it did not verify the caller either.
-- The original security-patch SQL revoked EXECUTE only from PUBLIC.
-- Supabase default privileges also grant EXECUTE to anon and authenticated
-- explicitly, so those grants survived and an anonymous caller could mint
-- wallet money. This was proved live in a rolled-back test.
--
-- Fix, in two independent layers:
--   1. Redefine the function with the exact existing credit logic plus a
--      service_role check at the top.
--   2. Revoke ALL function privileges from public, anon and authenticated,
--      then grant EXECUTE only to service_role.
--
-- The two legitimate callers are flutterwave-wallet-fund-reconcile and
-- flutterwave-virtual-account-reconcile. Both call this RPC with the
-- service role key, so auth.role() is service_role on those calls. No app
-- code calls this function.
--
-- Idempotent. Run in the Supabase SQL editor as postgres. The verification
-- and abuse-check SELECTs at the bottom are read-only.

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
  -- Caller lock. Grants below are the first lock; this check is the second
  -- lock if a future SQL file or dashboard change grants EXECUTE again.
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

  -- Lock the wallet row first, so concurrent credits for the same wallet
  -- serialise here instead of racing on the balance. Also proves the
  -- wallet belongs to the user the trusted caller named.
  select user_id into v_owner
    from public.wallets where id = p_wallet_id for update;
  if not found then
    raise exception 'credit_wallet_atomic: wallet % not found', p_wallet_id;
  end if;
  if v_owner is distinct from p_user_id then
    raise exception 'credit_wallet_atomic: wallet % does not belong to user %', p_wallet_id, p_user_id;
  end if;

  -- Balance move and ledger insert in ONE transaction: either both happen
  -- or neither does. A unique violation on the credit row rolls the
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

revoke all on function public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text)
  to service_role;

-- ======================================================================
-- Verification. Expected:
--   anon          can_execute = false
--   authenticated can_execute = false
--   service_role  can_execute = true
-- The grantee list should not contain PUBLIC, anon or authenticated.
-- ======================================================================
select
  r.role_name,
  has_function_privilege(
    r.role_name,
    'public.credit_wallet_atomic(uuid, uuid, numeric, text, text, jsonb, text)',
    'EXECUTE'
  ) as can_execute
from (values ('anon'), ('authenticated'), ('service_role')) as r(role_name)
order by r.role_name;

select
  case when acl.grantee = 0 then 'PUBLIC' else grantee_role.rolname end as grantee,
  acl.privilege_type,
  acl.is_grantable
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) as acl
left join pg_roles grantee_role on grantee_role.oid = acl.grantee
where n.nspname = 'public'
  and p.proname = 'credit_wallet_atomic'
  and pg_get_function_identity_arguments(p.oid) =
      'p_wallet_id uuid, p_user_id uuid, p_amount numeric, p_reference text, p_title text, p_metadata jsonb, p_bucket text'
order by grantee, acl.privilege_type;

-- ======================================================================
-- Abuse check, read-only. This cannot prove a credit was paid for from
-- inside the database alone, because an attacker who could call the old
-- function could also forge metadata. It flags funding credits that do
-- not have the exact shape the two legitimate reconcile functions write,
-- and lists the Flutterwave transaction id so each row can be compared
-- with the Flutterwave dashboard.
--
-- Legitimate shape:
--   * type credit, status successful
--   * reference starts with CRD-
--   * metadata provider = flutterwave
--   * metadata kind = wallet_funding or virtual_account_funding
--   * metadata flutterwave_transaction_id and payment_reference present
--   * a matching debit gate row exists with reference =
--     metadata payment_reference and the same Flutterwave transaction id
--   * credit amount does not exceed metadata amount_paid, when present
--
-- Expected: zero rows. Any row returned needs manual review against
-- Flutterwave before launch. Do not delete or reverse a row from this
-- output alone.
-- ======================================================================
with funding_credits as (
  select
    t.id,
    t.created_at,
    t.user_id,
    t.wallet_id,
    t.amount,
    t.reference,
    t.title,
    t.metadata,
    t.metadata->>'kind' as kind,
    t.metadata->>'provider' as provider,
    t.metadata->>'flutterwave_transaction_id' as flutterwave_transaction_id,
    t.metadata->>'payment_reference' as payment_reference,
    case
      when t.metadata->>'amount_paid' ~ '^-?[0-9]+(\.[0-9]+)?$'
        then (t.metadata->>'amount_paid')::numeric
      else null
    end as amount_paid
  from public.transactions t
  where t.type = 'credit'
    and t.status = 'successful'
    and t.metadata->>'kind' in ('wallet_funding', 'virtual_account_funding')
)
select
  fc.created_at,
  fc.id as credit_transaction_id,
  fc.user_id,
  fc.wallet_id,
  fc.amount,
  fc.reference,
  fc.kind,
  fc.provider,
  fc.flutterwave_transaction_id,
  fc.payment_reference,
  fc.amount_paid,
  concat_ws(
    '; ',
    case when fc.reference not like 'CRD-%' then 'reference is not CRD-' end,
    case when fc.provider is distinct from 'flutterwave' then 'provider is not flutterwave' end,
    case when nullif(trim(fc.flutterwave_transaction_id), '') is null then 'missing Flutterwave transaction id' end,
    case when nullif(trim(fc.payment_reference), '') is null then 'missing payment reference' end,
    case when fc.amount_paid is not null and fc.amount > fc.amount_paid then 'credit exceeds amount_paid' end,
    case when nullif(trim(fc.metadata->>'amount_paid'), '') is not null and fc.amount_paid is null then 'amount_paid is not numeric' end,
    case when not exists (
      select 1
      from public.transactions gate
      where gate.type = 'debit'
        and gate.reference = fc.payment_reference
        and gate.metadata->>'flutterwave_transaction_id' = fc.flutterwave_transaction_id
    ) then 'no matching debit gate row' end
  ) as review_reason
from funding_credits fc
where fc.reference not like 'CRD-%'
   or fc.provider is distinct from 'flutterwave'
   or nullif(trim(fc.flutterwave_transaction_id), '') is null
   or nullif(trim(fc.payment_reference), '') is null
   or (fc.amount_paid is not null and fc.amount > fc.amount_paid)
   or (nullif(trim(fc.metadata->>'amount_paid'), '') is not null and fc.amount_paid is null)
   or not exists (
        select 1
        from public.transactions gate
        where gate.type = 'debit'
          and gate.reference = fc.payment_reference
          and gate.metadata->>'flutterwave_transaction_id' = fc.flutterwave_transaction_id
      )
order by fc.created_at desc;

-- Duplicate funding credits for one Flutterwave transaction id. Expected:
-- zero rows. The partial unique indexes should already prevent this for
-- the two legitimate kinds, so a row here is also a manual-review item.
select
  metadata->>'flutterwave_transaction_id' as flutterwave_transaction_id,
  count(*) as credit_rows,
  sum(amount) as total_credited,
  array_agg(id order by created_at) as credit_transaction_ids
from public.transactions
where type = 'credit'
  and status = 'successful'
  and metadata->>'kind' in ('wallet_funding', 'virtual_account_funding')
  and nullif(trim(metadata->>'flutterwave_transaction_id'), '') is not null
group by metadata->>'flutterwave_transaction_id'
having count(*) > 1
order by credit_rows desc, flutterwave_transaction_id;
