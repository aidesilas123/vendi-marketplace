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
--     counter, used_at and expires_at. Only the service role writes rows
--     (edge functions and this RPC); the SELECT policy lets each code holder
--     read their own code — the buyer for 'handover', the seller for
--     'return' — and nobody else.
--   * RPC get_or_create_handover_code(p_transaction_ref): the ONLY way
--     a forward code comes into being. SECURITY DEFINER, but the caller
--     must be the buyer of that escrow (transactions.user_id =
--     auth.uid(), type 'escrow_hold', status 'pending', no inspection
--     window stamped yet). Returns the existing unused code, or generates
--     one (100000-999999), inserts it and returns it. If the only row is
--     already used, it raises (handover already done). If the existing
--     unused code has expired, a fresh code is minted on the same row
--     (attempts reset). A wrong-code attempt is counted by the edge
--     functions, not here; 5 wrong attempts locks the code (the fallback
--     is the existing confirm-receipt / admin force, so a lock never
--     bricks a deal).
--   * RPC increment_handover_attempts(p_code_id): the ONLY way an
--     attempt is counted. One atomic UPDATE (attempts = attempts + 1
--     WHERE attempts < 5 RETURNING attempts) — parallel wrong guesses
--     cannot all read the same counter and write back the same +1.
--     Returns the new count, or NULL when the row is already locked.
--   * new_handover_code(): CSPRNG 6-digit code (pgcrypto
--     gen_random_bytes, rejection-sampled so 100000..999999 are equally
--     likely) — both directions use the same generator.
--
-- WHY THE CODES ARE STORED IN PLAINTEXT (audit M-02, deliberate):
-- hashing the code (sha256) would break the display flow — the buyer
-- and the seller must RE-READ the code from the row at meetup time
-- (the order page shows the forward code to the buyer, the dispute
-- page shows the return code to the seller). A hash-only store has no
-- code left to display. The mitigations instead are: expiry
-- (forward 7 days, return 30 days, enforced on verify in both edge
-- functions), RLS that lets only the code holder read the row, no
-- client INSERT/UPDATE/DELETE policy, and the atomic 5-attempt lockout.
--
-- RUN: paste into the Supabase SQL editor and run as postgres. Idempotent
-- — safe to re-run (CREATE TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS,
-- DROP POLICY IF EXISTS, CREATE OR REPLACE FUNCTION, unconditional
-- revoke/grant).
-- PRECONDITION: none. Verify after running: as the buyer of a paid
-- escrow, `select public.get_or_create_handover_code('<ref>')` returns
-- a 6-digit code; a second call returns the same code; as anyone else
-- it raises.
create extension if not exists pgcrypto;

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

-- M-02: codes expire. Forward codes live 7 days from mint, return codes
-- 30 days (set at mint time by the RPC / by resolve-dispute). Both edge
-- functions refuse an expired code on verify. Rows minted before this
-- column existed are backfilled below from created_at.
alter table public.handover_codes
  add column if not exists expires_at timestamptz;

update public.handover_codes
set expires_at = created_at + interval '7 days'
where kind = 'handover' and expires_at is null;

update public.handover_codes
set expires_at = created_at + interval '30 days'
where kind = 'return' and expires_at is null;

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

-- new_handover_code(): one CSPRNG 6-digit code for both directions
-- (audit M-01 — the forward path used Postgres random(), the return
-- path used crypto.getRandomValues). gen_random_bytes(4) is rejection-
-- sampled against the largest multiple of 900000 below 2^32, so every
-- code in 100000..999999 is equally likely (no modulo bias). Called
-- only from get_or_create_handover_code (SECURITY DEFINER context);
-- no client role may execute it directly.
create or replace function public.new_handover_code()
returns text
language plpgsql
set search_path = public
as $$
declare
  v_bytes bytea;
  v_n bigint;
  -- 2^32 rounded down to a multiple of 900000: draws at or above this
  -- are rejected and re-drawn, so the modulo below is unbiased.
  v_limit bigint := (4294967296::bigint / 900000) * 900000;
begin
  loop
    v_bytes := gen_random_bytes(4);
    v_n := (get_byte(v_bytes, 0)::bigint << 24)
         | (get_byte(v_bytes, 1)::bigint << 16)
         | (get_byte(v_bytes, 2)::bigint << 8)
         |  get_byte(v_bytes, 3)::bigint;
    exit when v_n < v_limit;
  end loop;
  return (100000 + (v_n % 900000))::text;
end;
$$;

revoke execute on function public.new_handover_code() from public, anon, authenticated;

-- increment_handover_attempts(p_code_id): atomic wrong-guess counter
-- (audit H-01). The edge functions used to read attempts, check < 5,
-- then write read_value + 1 — N parallel wrong guesses all read the
-- same counter and all write back the same +1, so the 5-guess lockout
-- (the only defence for a 6-digit code) could be bypassed with trivial
-- parallelism. This UPDATE is atomic: attempts can only move 0 -> 5,
-- never past it, no matter how many requests arrive at once. Returns
-- the new count, or NULL when the row is already locked (attempts >= 5)
-- or missing — the caller treats NULL as "locked" and never trusts a
-- separately-read counter value.
create or replace function public.increment_handover_attempts(p_code_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempts integer;
begin
  if p_code_id is null then
    raise exception 'code id is required';
  end if;

  update public.handover_codes
  set attempts = attempts + 1
  where id = p_code_id
    and attempts < 5
  returning attempts into v_attempts;

  if not found then
    return null;
  end if;
  return v_attempts;
end;
$$;

revoke execute on function public.increment_handover_attempts(uuid) from public, anon, authenticated;
grant execute on function public.increment_handover_attempts(uuid) to service_role;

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
  v_expires_at timestamptz;
begin
  if v_buyer is null then
    raise exception 'not authenticated';
  end if;
  if p_transaction_ref is null or length(trim(p_transaction_ref)) = 0 then
    raise exception 'transaction reference is required';
  end if;

  -- M-04: only a live, unconfirmed escrow can mint a code. A cancelled,
  -- disputed, released or already-confirmed escrow must not hand out a
  -- live-looking code for a dead deal. ORDER BY + LIMIT 1 so the check
  -- never runs against an arbitrary row if two escrow_hold rows ever
  -- shared a reference (references are unique in practice).
  select id, user_id, seller_id, metadata into v_tx
  from public.transactions
  where reference = trim(p_transaction_ref)
    and type = 'escrow_hold'
    and status = 'pending'
  order by created_at desc
  limit 1;
  if not found then
    raise exception 'transaction not found';
  end if;
  if v_tx.user_id is distinct from v_buyer then
    raise exception 'only the buyer can see this order''s handover code';
  end if;
  if (v_tx.metadata->>'inspection_ends_at') is not null then
    raise exception 'receipt was already confirmed for this order';
  end if;

  -- An unused code already exists: hand it back, never mint a second —
  -- unless it has expired, in which case mint a fresh code on the same
  -- row (attempts reset) so a stale code is never handed out.
  select code, expires_at into v_code, v_expires_at
  from public.handover_codes
  where transaction_ref = trim(p_transaction_ref)
    and kind = 'handover'
    and used_at is null;
  if v_code is not null then
    if v_expires_at is not null and v_expires_at <= now() then
      v_code := public.new_handover_code();
      update public.handover_codes
      set code = v_code,
          attempts = 0,
          expires_at = now() + interval '7 days',
          created_at = now()
      where transaction_ref = trim(p_transaction_ref)
        and kind = 'handover'
        and used_at is null;
    end if;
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

  -- M-01: CSPRNG code (was floor(random() * 900000) + 100000).
  v_code := public.new_handover_code();
  insert into public.handover_codes (transaction_id, transaction_ref, kind, buyer_id, seller_id, code, expires_at)
  values (v_tx.id, trim(p_transaction_ref), 'handover', v_tx.user_id, v_tx.seller_id, v_code, now() + interval '7 days')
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

-- Only logged-in users may call it. Revoking from PUBLIC as well as
-- anon (audit C-L1): the default PUBLIC grant survives a revoke from
-- anon/authenticated alone. The explicit grant to authenticated below
-- is what still lets buyers call it. The service role needs no grant:
-- it bypasses RLS and grants by default.
revoke execute on function public.get_or_create_handover_code(text) from public, anon;
grant execute on function public.get_or_create_handover_code(text) to authenticated;
