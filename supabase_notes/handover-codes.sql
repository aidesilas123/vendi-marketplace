-- supabase_notes/handover-codes.sql
--
-- Seller handover codes (both directions). A 6-digit code proves the
-- item changed hands at a meetup, so neither side can lie about it:
--   * FORWARD (kind='handover'): the buyer shows the code, the seller
--     enters it in confirm-handover. Once verified, the inspection
--     window starts and the buyer can no longer cancel — only dispute.
--   * RETURN (kind='return'): the seller shows the code, the buyer
--     enters it in confirm-return. Once verified, the refund moves in
--     full. The code is created by resolve-dispute when the admin
--     decides a refund in inspection (dispute -> 'awaiting_return').
--
-- What this does:
--   * table public.handover_codes, one row per deal per direction
--     (unique on transaction_ref + kind), with the code, an attempt
--     counter and used_at. Only the service role writes rows (edge
--     functions and this RPC); the SELECT policy lets each code holder
--     read their own code — the buyer for 'handover', the seller for
--     'return' — and nobody else.
--   * RPC get_or_create_handover_code(p_transaction_ref): the ONLY way
--     a forward code comes into being. SECURITY DEFINER, but the caller
--     must be the buyer of that escrow (transactions.user_id =
--     auth.uid(), type 'escrow_hold'). Returns the existing unused code,
--     or generates one (100000-999999), inserts it and returns it. If
--     the only row is already used, it raises (handover already done).
--     A wrong-code attempt is counted by the edge functions, not here;
--     5 wrong attempts locks the code (the fallback is the existing
--     confirm-receipt / admin force, so a lock never bricks a deal).
--
-- RUN: paste into the Supabase SQL editor and run as postgres. Idempotent
-- — safe to re-run (CREATE TABLE IF NOT EXISTS, DROP POLICY IF EXISTS,
-- CREATE OR REPLACE FUNCTION, unconditional revoke/grant).
-- PRECONDITION: none. Verify after running: as the buyer of a paid
-- escrow, `select public.get_or_create_handover_code('<ref>')` returns
-- a 6-digit code; a second call returns the same code; as anyone else
-- it raises.
create table if not exists public.handover_codes (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid not null references public.transactions (id) on delete cascade,
  transaction_ref text not null,
  kind text not null check (kind in ('handover', 'return')),
  buyer_id uuid not null,
  seller_id uuid not null,
  code text not null,
  attempts int not null default 0,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  unique (transaction_ref, kind)
);

alter table public.handover_codes enable row level security;

drop policy if exists "handover_codes_select_holder" on public.handover_codes;
create policy "handover_codes_select_holder" on public.handover_codes
  for select using (
    (kind = 'handover' and buyer_id = auth.uid())
    or (kind = 'return' and seller_id = auth.uid())
  );
-- No INSERT / UPDATE / DELETE policy for authenticated: only the service
-- role (edge functions) and the RPC below write rows. The default deny
-- applies to anon and authenticated alike.

-- get_or_create_handover_code(p_transaction_ref): returns the forward
-- handover code for an escrow, creating it if there is none. SECURITY
-- DEFINER (bypasses RLS for the read/insert), but the caller check
-- inside is the lock: the caller must be the buyer of that escrow_hold.
create or replace function public.get_or_create_handover_code(p_transaction_ref text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_buyer uuid := auth.uid();
  v_tx record;
  v_code text;
begin
  if v_buyer is null then
    raise exception 'not authenticated';
  end if;
  if p_transaction_ref is null or length(trim(p_transaction_ref)) = 0 then
    raise exception 'transaction reference is required';
  end if;

  select id, user_id, seller_id into v_tx
  from public.transactions
  where reference = trim(p_transaction_ref)
    and type = 'escrow_hold';
  if not found then
    raise exception 'transaction not found';
  end if;
  if v_tx.user_id is distinct from v_buyer then
    raise exception 'only the buyer can see this order''s handover code';
  end if;

  -- An unused code already exists: hand it back, never mint a second.
  select code into v_code
  from public.handover_codes
  where transaction_ref = trim(p_transaction_ref)
    and kind = 'handover'
    and used_at is null;
  if v_code is not null then
    return v_code;
  end if;

  if exists (
    select 1 from public.handover_codes
    where transaction_ref = trim(p_transaction_ref)
      and kind = 'handover'
      and used_at is not null
  ) then
    raise exception 'handover already done for this order';
  end if;

  v_code := (floor(random() * 900000) + 100000)::int::text;
  insert into public.handover_codes (transaction_id, transaction_ref, kind, buyer_id, seller_id, code)
  values (v_tx.id, trim(p_transaction_ref), 'handover', v_tx.user_id, v_tx.seller_id, v_code)
  on conflict (transaction_ref, kind) do nothing;
  -- A concurrent create may have won the race: re-read the row it made.
  select code into v_code
  from public.handover_codes
  where transaction_ref = trim(p_transaction_ref)
    and kind = 'handover'
    and used_at is null;
  if v_code is null then
    raise exception 'could not create handover code';
  end if;
  return v_code;
end;
$$;

-- Only logged-in users may call it (anon held it before through the
-- default PUBLIC grant). The service role needs no grant: it bypasses
-- RLS and grants by default.
revoke execute on function public.get_or_create_handover_code(text) from anon;
grant execute on function public.get_or_create_handover_code(text) to authenticated;
