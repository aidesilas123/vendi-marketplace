-- supabase_notes/withdrawal-fee.sql
--
-- Withdrawal fee (2026-12-10): the user pays the Flutterwave transfer
-- fee on every withdrawal. The fee is enforced HERE, on the server, not
-- only shown in the app — the app shows the fee and the "You receive"
-- line, but a client could bypass a display-only fee, so the server
-- computes the fee itself from the amount and applies the same rule.
--
-- Fee tiers (Flutterwave, plus 7.5% VAT on the fee):
--   amount up to 5,000        -> 10  + VAT = 10.75
--   amount 5,000 to 50,000    -> 25  + VAT = 26.88
--   amount above 50,000       -> 50  + VAT = 53.75
-- The edge function (process-withdrawal) computes the fee from these
-- tiers. The RPC below only validates it: fee >= 0, fee <= amount, and
-- the send amount is either the full amount or the amount minus the fee.
--
-- Hybrid rule (who pays the fee, decided 2026-12-10):
--   balance covers amount + fee -> fee comes from the balance:
--     debit = amount + fee, send = amount (user receives the full amount)
--   balance covers amount only  -> fee comes from the amount:
--     debit = amount, send = amount - fee (user receives amount minus fee)
--   balance below the amount    -> rejected, insufficient funds
-- In both cases debit = send + fee. The transaction row carries the SEND
-- amount (what the user receives and what is paid out), and metadata
-- carries fee, fee_from ('balance' or 'amount') and entered_amount.
--
-- What this file changes:
--   1. initiate_withdrawal gains p_fee and p_send_amount. The old 7-arg
--      version is dropped first (CREATE OR REPLACE alone would leave it
--      live as an overload). Calls without the new args still work: they
--      default to fee 0 and send = amount, the old behaviour.
--   2. refund_failed_withdrawal now refunds the FULL debit (send + fee),
--      not just the send amount. A failed withdrawal must return every
--      naira the wallet lost, fee included.
--
-- RUN ORDER: run this file FIRST, then deploy the updated
-- process-withdrawal function (it passes p_fee and p_send_amount, which
-- the old RPC would reject). Idempotent: safe to re-run.
-- RUN: paste into the Supabase SQL editor and run as postgres.

-- ---------------------------------------------------------------------------
-- 1. initiate_withdrawal: fee-aware
-- ---------------------------------------------------------------------------

drop function if exists public.initiate_withdrawal(uuid, uuid, numeric, text, text, jsonb, text);

create or replace function public.initiate_withdrawal(
  p_wallet_id uuid,
  p_user_id uuid,
  p_amount numeric,
  p_reference text,
  p_title text,
  p_metadata jsonb default '{}'::jsonb,
  p_fingerprint text default null,
  p_fee numeric default 0,
  p_send_amount numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx jsonb;
  v_tx_id uuid;
  v_balance numeric;
  v_owner uuid;
  v_existing_user uuid;
  v_existing_wallet uuid;
  v_existing_amount numeric;
  v_existing_fingerprint text;
  v_existing_type text;
  v_existing_kind text;
  v_existing_fee numeric;
  v_existing_fee_from text;
  v_daily_total numeric := 0;
  v_send numeric;
  v_debit numeric;
  v_fee_from text;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'Amount must be positive';
  end if;
  -- Minimum withdrawal (audit L15): ₦100. The edge function
  -- (process-withdrawal MIN_WITHDRAWAL = 100) and the WithdrawPage
  -- (MIN_WITHDRAWAL = 100) already enforce it, but the RPC is the
  -- authoritative check — a direct caller must not be able to start a
  -- ₦1 withdrawal. Amounts here are NAIRA (max 500000, daily 1000000
  -- below), so ₦100 is p_amount < 100, i.e. 10000 kobo.
  -- p_amount is the amount the user ENTERED; the fee is separate (below),
  -- so the minimum applies to what the user typed, not to what is sent.
  if p_amount < 100 then
    raise exception 'Minimum withdrawal is ₦100';
  end if;
  -- Reject PostgreSQL numeric special values (NaN, Infinity) and amounts
  -- with more than two decimal places. These must be enforced in the RPC,
  -- not only in the Edge Function — the RPC is the authoritative check.
  -- p_amount is numeric, so a literal NaN/Infinity would arrive as the
  -- text 'NaN'/'Infinity' cast to numeric; the upper() test catches them.
  if upper(p_amount::text) in ('NAN', 'INFINITY', '-INFINITY') then
    raise exception 'Invalid withdrawal amount';
  end if;
  if p_amount <> round(p_amount, 2) then
    raise exception 'Withdrawal amount cannot exceed two decimal places';
  end if;
  -- Maximum withdrawal amounts (Aide's numbers, 2026-11-12): ₦500,000 per
  -- transaction, ₦1,000,000 per day. The RPC is the authoritative
  -- enforcement point; the Edge Function and the frontend must match it.
  if p_amount > 500000 then
    raise exception 'Maximum withdrawal is ₦500,000';
  end if;
  if p_user_id is null then
    raise exception 'User ID is required';
  end if;
  if p_wallet_id is null then
    raise exception 'Wallet ID is required';
  end if;
  if p_reference is null or length(trim(p_reference)) = 0 then
    raise exception 'Reference is required';
  end if;
  -- The reference must be a withdrawal reference (VENDI-<key>). A
  -- non-withdrawal reference must never reach the duplicate lookup.
  if p_reference not like 'VENDI-%' then
    raise exception 'Reference must be a withdrawal reference';
  end if;
  -- The fingerprint is REQUIRED for every new withdrawal. A missing
  -- fingerprint must not let a duplicate slip through unchecked.
  if p_fingerprint is null or length(trim(p_fingerprint)) = 0 then
    raise exception 'Fingerprint is required';
  end if;
  -- The fingerprint stored in metadata must match the fingerprint argument.
  -- Otherwise the function could receive one fingerprint but store another.
  if (p_metadata->>'fingerprint') is distinct from p_fingerprint then
    raise exception 'Metadata fingerprint does not match';
  end if;
  -- The transaction must be marked as a withdrawal before it is created.
  -- Every row this RPC inserts must be eligible for the withdrawal
  -- settlement/refund workflow (the refund RPC and the webhook enforce
  -- transaction_kind = 'withdrawal'); a row without the marker could never
  -- be settled or refunded.
  if p_metadata->>'transaction_kind' is distinct from 'withdrawal' then
    raise exception 'Transaction must be marked as a withdrawal';
  end if;

  -- ---- Fee (2026-12-10): the user pays the Flutterwave transfer fee. ----
  -- p_fee defaults to 0 (old callers), p_send_amount defaults to p_amount.
  -- The fee must be a sane number, and the send amount must be either the
  -- full entered amount (fee from the balance) or the entered amount minus
  -- the fee (fee from the amount). Anything else is a caller bug: the
  -- debit would not match the fee rule, so refuse rather than guess.
  if p_fee is null then
    p_fee := 0;
  end if;
  if p_fee < 0 or p_fee > p_amount then
    raise exception 'Invalid withdrawal fee';
  end if;
  if upper(p_fee::text) in ('NAN', 'INFINITY', '-INFINITY') then
    raise exception 'Invalid withdrawal fee';
  end if;
  if p_fee <> round(p_fee, 2) then
    raise exception 'Withdrawal fee cannot exceed two decimal places';
  end if;
  if p_send_amount is null then
    p_send_amount := p_amount;
  end if;
  if p_send_amount <= 0 then
    raise exception 'Send amount must be positive';
  end if;
  if p_send_amount <> round(p_send_amount, 2) then
    raise exception 'Send amount cannot exceed two decimal places';
  end if;
  if p_send_amount <> p_amount and p_send_amount <> round(p_amount - p_fee, 2) then
    raise exception 'Invalid withdrawal fee';
  end if;
  -- The fee source follows from the send amount: full amount sent means
  -- the fee came from the balance; amount minus fee sent means the fee
  -- came from the amount. In both cases debit = send + fee.
  v_send := p_send_amount;
  v_debit := round(v_send + p_fee, 2);
  v_fee_from := case when v_send = p_amount then 'balance' else 'amount' end;
  -- The metadata must agree with the fee the caller passed: a row whose
  -- stored fee disagrees with the fee actually charged could never be
  -- refunded correctly. The edge function always stamps fee, fee_from
  -- and entered_amount; a caller that does not is rejected.
  if coalesce((p_metadata->>'fee')::numeric, -1) <> p_fee then
    raise exception 'Metadata fee does not match';
  end if;
  if (p_metadata->>'fee_from') is distinct from v_fee_from then
    raise exception 'Metadata fee source does not match';
  end if;
  if coalesce((p_metadata->>'entered_amount')::numeric, -1) <> p_amount then
    raise exception 'Metadata entered amount does not match';
  end if;

  -- Fast path: this reference already exists. Only return it when it is
  -- the caller's own WITHDRAWAL (type 'debit', VENDI-% reference,
  -- metadata transaction_kind = 'withdrawal') for the same send amount,
  -- the same fee AND the same request fingerprint. A stored fingerprint
  -- is required — a row without one cannot be verified, so it is an
  -- error, not a silent return. Anything else is an error, never a
  -- silent return.
  select to_jsonb(t), t.user_id, t.wallet_id, t.amount, t.metadata->>'fingerprint', t.type, t.metadata->>'transaction_kind',
         coalesce((t.metadata->>'fee')::numeric, 0), t.metadata->>'fee_from'
    into v_tx, v_existing_user, v_existing_wallet, v_existing_amount, v_existing_fingerprint, v_existing_type, v_existing_kind,
         v_existing_fee, v_existing_fee_from
  from public.transactions t
  where t.reference = p_reference;
  if v_tx is not null then
    if v_existing_type <> 'debit' or v_existing_kind <> 'withdrawal' then
      raise exception 'Reference is not a withdrawal';
    end if;
    if v_existing_user <> p_user_id or v_existing_wallet <> p_wallet_id then
      raise exception 'Reference already used by another withdrawal';
    end if;
    if v_existing_amount <> -v_send then
      raise exception 'Reference already used with a different amount';
    end if;
    if v_existing_fee <> p_fee or v_existing_fee_from is distinct from v_fee_from then
      raise exception 'Reference already used with a different fee';
    end if;
    if v_existing_fingerprint is null then
      raise exception 'Existing withdrawal has no fingerprint; cannot verify';
    end if;
    if v_existing_fingerprint <> p_fingerprint then
      raise exception 'Reference already used with different withdrawal details';
    end if;
    return jsonb_build_object('transaction', v_tx, 'duplicate', true);
  end if;

  -- Serialize withdrawals at the USER level, before the wallet lock. The
  -- wallet row lock alone only serializes withdrawals against the SAME
  -- wallet. If a user somehow has multiple wallets, two withdrawals against
  -- different wallet rows could calculate the same daily total concurrently
  -- and both pass, exceeding the daily limit. This advisory lock makes all
  -- withdrawals for one user wait for one another, so the daily-total check
  -- below always sees the current total. Keep the wallet lock too — it
  -- protects the balance itself.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':withdrawal-daily', 0));

  -- Lock the wallet row so concurrent withdrawals serialise on this wallet.
  select balance, user_id into v_balance, v_owner
  from public.wallets
  where id = p_wallet_id
  for update;
  if not found then
    raise exception 'Wallet not found';
  end if;
  if v_owner <> p_user_id then
    raise exception 'Wallet does not belong to caller';
  end if;
  -- The balance must cover the FULL debit (send + fee), not just the send
  -- amount: the fee is real money leaving the wallet in the fee-from-
  -- balance case, and the entered amount in the fee-from-amount case.
  if v_balance < v_debit then
    raise exception 'Insufficient verified funds';
  end if;

  -- Recheck the reference AFTER the lock: a concurrent request may have
  -- inserted it while we were waiting. Same ownership + amount + fee +
  -- fingerprint + withdrawal-type checks.
  v_tx := null;
  select to_jsonb(t), t.user_id, t.wallet_id, t.amount, t.metadata->>'fingerprint', t.type, t.metadata->>'transaction_kind',
         coalesce((t.metadata->>'fee')::numeric, 0), t.metadata->>'fee_from'
    into v_tx, v_existing_user, v_existing_wallet, v_existing_amount, v_existing_fingerprint, v_existing_type, v_existing_kind,
         v_existing_fee, v_existing_fee_from
  from public.transactions t
  where t.reference = p_reference;
  if v_tx is not null then
    if v_existing_type <> 'debit' or v_existing_kind <> 'withdrawal' then
      raise exception 'Reference is not a withdrawal';
    end if;
    if v_existing_user <> p_user_id or v_existing_wallet <> p_wallet_id then
      raise exception 'Reference already used by another withdrawal';
    end if;
    if v_existing_amount <> -v_send then
      raise exception 'Reference already used with a different amount';
    end if;
    if v_existing_fee <> p_fee or v_existing_fee_from is distinct from v_fee_from then
      raise exception 'Reference already used with a different fee';
    end if;
    if v_existing_fingerprint is null then
      raise exception 'Existing withdrawal has no fingerprint; cannot verify';
    end if;
    if v_existing_fingerprint <> p_fingerprint then
      raise exception 'Reference already used with different withdrawal details';
    end if;
    return jsonb_build_object('transaction', v_tx, 'duplicate', true);
  end if;

  -- Daily limit (Nigerian calendar day). Checked AFTER the wallet lock
  -- and AFTER the duplicate recheck, so concurrent withdrawals for the
  -- same wallet are serialized while the daily total is computed — two
  -- simultaneous requests cannot both slip under the cap. Counts pending
  -- + successful withdrawals only (failed/cancelled do not count).
  -- Aide's number (2026-11-12): ₦1,000,000 per day.
  -- The total counts the FULL debit (send + fee) of each withdrawal, not
  -- just the send amount: the fee is money leaving the wallet too. Old
  -- rows carry fee 0 in metadata, so they count exactly as before.
  select coalesce(sum(abs(amount) + coalesce((metadata->>'fee')::numeric, 0)), 0) into v_daily_total
  from public.transactions
  where user_id = p_user_id
    and type = 'debit'
    and status in ('pending', 'successful')
    and metadata->>'transaction_kind' = 'withdrawal'
    and created_at >= date_trunc('day', clock_timestamp() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos';
  if v_daily_total + v_debit > 1000000 then
    raise exception 'Daily withdrawal limit exceeded';
  end if;

  -- Debit + ledger insert in the same transaction: either both happen or neither.
  -- The wallet loses the FULL debit (send + fee); the ledger row carries
  -- the SEND amount (what the user receives and what is paid out), with
  -- the fee in metadata so the refund path can return the full debit.
  update public.wallets
  set balance = balance - v_debit,
      updated_at = now()
  where id = p_wallet_id;

  insert into public.transactions (wallet_id, user_id, amount, type, status, title, reference, metadata)
  values (p_wallet_id, p_user_id, -v_send, 'debit', 'pending', p_title, p_reference, p_metadata)
  returning id into v_tx_id;

  select to_jsonb(t) into v_tx
  from public.transactions t
  where t.id = v_tx_id;

  return jsonb_build_object('transaction', v_tx, 'duplicate', false);
end;
$$;

-- Only the service role (edge functions) may call it. Revoking from PUBLIC
-- as well: the default PUBLIC grant survives a revoke from anon/authenticated.
revoke all on function public.initiate_withdrawal(uuid, uuid, numeric, text, text, jsonb, text, numeric, numeric) from public, anon, authenticated;
grant execute on function public.initiate_withdrawal(uuid, uuid, numeric, text, text, jsonb, text, numeric, numeric) to service_role;

-- ---------------------------------------------------------------------------
-- 2. refund_failed_withdrawal: refund the FULL debit (send + fee)
-- ---------------------------------------------------------------------------
-- A failed withdrawal must return every naira the wallet lost. The wallet
-- was debited send + fee, but the ledger row only carries the send amount,
-- so crediting abs(amount) alone would keep the fee. The fee lives in
-- metadata (stamped by initiate_withdrawal); add it back too. Rows created
-- before the fee existed carry fee 0, so they refund exactly as before.

create or replace function public.refund_failed_withdrawal(p_reference text, p_from_statuses text[], p_provider_status text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx public.transactions%rowtype;
  v_provider_status text;
  v_refund numeric;
begin
  -- The reference must be a real one; an empty reference would silently
  -- match nothing and return null, hiding a caller bug. It must also be a
  -- Vendi withdrawal reference (VENDI-<key>): this RPC must never refund a
  -- checkout, fee, or any other kind of transaction, no matter who calls it.
  -- The webhook and the other callers filter by VENDI-% too, but this is the
  -- authoritative enforcement — filtering in the caller alone is not enough.
  if p_reference is null or length(trim(p_reference)) = 0 then
    raise exception 'Reference is required';
  end if;
  if p_reference not like 'VENDI-%' then
    raise exception 'Reference is not a withdrawal';
  end if;

  -- Only 'pending' and 'successful' may ever be refunded. 'pending' is a
  -- transfer that never completed; 'successful' is one the bank reversed
  -- after it completed (REVERSED_DISBURSEMENT — the money came back, so the
  -- user must be credited). 'failed', 'cancelled', 'disputed' and
  -- 'processing' must never be refunded: crediting one of those would pay
  -- the user twice. The caller supplies the list, but the function enforces
  -- the allowlist — a buggy or malicious caller cannot widen it.
  if p_from_statuses is null or array_length(p_from_statuses, 1) is null then
    raise exception 'from_statuses is required';
  end if;
  -- Reject NULL elements: a NULL inside the array makes `s not in (...)`
  -- evaluate to NULL (not true), so the allowlist check below would silently
  -- let it through. A NULL status must never be an accepted input.
  if exists (select 1 from unnest(p_from_statuses) s where s is null) then
    raise exception 'from_statuses must not contain null';
  end if;
  if exists (select 1 from unnest(p_from_statuses) s where s not in ('pending', 'successful')) then
    raise exception 'Only pending or successful withdrawals can be refunded';
  end if;

  -- Provider evidence (audit M-14): the caller must not be taken at its
  -- word for 'successful'. Normalise the supplied provider status and
  -- reject garbage outright — an unknown string is a caller bug, and a
  -- caller bug on a money path must fail closed, not refund.
  v_provider_status := upper(trim(coalesce(p_provider_status, '')));
  if p_provider_status is not null and v_provider_status not in
    ('SUCCESS', 'COMPLETED', 'FAILED', 'REVERSED', 'PENDING', 'IN_PROGRESS',
     'PENDING_AUTHORIZATION', 'OTP_EMAIL_DISPATCH_FAILED', 'EXPIRED',
     'NOT_FOUND', 'UNKNOWN') then
    raise exception 'Unknown provider status for refund: %', p_provider_status;
  end if;
  if 'successful' = any(p_from_statuses) then
    -- A completed transfer is only refundable when the provider confirms
    -- the money came back (REVERSED) or never landed (FAILED). SUCCESS /
    -- COMPLETED means the transfer is still good — refunding it would
    -- double-pay. Anything else (PENDING, UNKNOWN, missing) is not a
    -- confirmed reversal: refuse, and let the caller re-verify.
    if v_provider_status not in ('REVERSED', 'FAILED') then
      raise exception 'Provider verification is required to refund a successful withdrawal: provider status must be REVERSED or FAILED, got %', coalesce(p_provider_status, '(none)');
    end if;
  end if;

  -- Claim the withdrawal exactly once: flip to 'failed' only if it is still
  -- in one of the given statuses and is a withdrawal (type 'debit', VENDI-%
  -- reference, AND metadata transaction_kind = 'withdrawal'). The
  -- transaction_kind is an independent marker set at creation: a reference
  -- prefix and debit type alone do not prove a row is a withdrawal, so the
  -- RPC requires all three. Two concurrent calls can only claim it once
  -- (row lock + re-check).
  update public.transactions
     set status = 'failed'
   where reference = p_reference
     and reference like 'VENDI-%'
     and status = any(p_from_statuses)
     and type = 'debit'
     and metadata->>'transaction_kind' = 'withdrawal'
  returning * into v_tx;

  if not found then
    return null;
  end if;

  -- Withdrawals are stored as negative amounts. A zero or positive amount
  -- here means bad data, and crediting abs() of it would pay money that was
  -- never taken. Refuse loudly instead of refunding it.
  if v_tx.amount >= 0 then
    raise exception 'Invalid withdrawal amount for refund';
  end if;

  -- The refund is the FULL debit: the send amount plus the fee that was
  -- taken with it. The fee lives in metadata (stamped at creation);
  -- rows created before the fee existed carry fee 0, so they refund
  -- exactly as before.
  v_refund := abs(v_tx.amount) + coalesce((v_tx.metadata->>'fee')::numeric, 0);

  -- Same transaction as the flip above: a crash can never leave the status
  -- changed without the refund. The refund goes back to the withdrawable
  -- balance (the withdrawal was debited from balance).
  update public.wallets
     set balance = balance + v_refund,
         updated_at = now()
   where id = v_tx.wallet_id;

  if not found then
    raise exception 'refund_failed_withdrawal: wallet % not found for reference %', v_tx.wallet_id, p_reference;
  end if;

  return jsonb_build_object(
    'id', v_tx.id,
    'wallet_id', v_tx.wallet_id,
    'amount', v_tx.amount,
    'refunded_amount', v_refund,
    'reference', v_tx.reference,
    'provider_status', v_provider_status
  );
end;
$$;

-- Only the service role (the webhook / process-withdrawal / reconcile) may
-- call this. A client calling it directly could flip someone's pending
-- withdrawal to 'failed'. Revoking from PUBLIC as well: the default PUBLIC
-- grant survives a revoke from anon/authenticated alone.
revoke all on function public.refund_failed_withdrawal(text, text[], text) from public, anon, authenticated;
grant execute on function public.refund_failed_withdrawal(text, text[], text) to service_role;
