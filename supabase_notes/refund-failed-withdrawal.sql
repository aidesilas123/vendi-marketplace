-- supabase_notes/refund-failed-withdrawal.sql
--
-- Atomic failed-withdrawal refund (fixes the non-atomic failAndRefund in
-- monnify-webhook: the old code flipped the transaction to 'failed' first,
-- then refunded the wallet in a separate call, so a crash in between lost
-- the money — and a Monnify retry could not fix it, because the row was
-- already 'failed' and the retry only looks for 'pending' rows).
--
-- This RPC flips the status AND credits the wallet in ONE database
-- transaction, so they either both happen or neither does. Exactly once:
-- the conditional UPDATE claims the row, so a retry (or a concurrent call)
-- finds it already 'failed' and does nothing.
--
-- RUN in the Supabase SQL editor, then redeploy monnify-webhook (the webhook
-- now calls this RPC instead of doing the two writes itself).
--
-- PROVIDER VERIFICATION (audit M-14): this RPC must not take the
-- caller's word for 'successful'. A row in status 'successful' means
-- the bank transfer COMPLETED — refunding it on a caller's say-so
-- pays the user twice (once by the bank, once by the refund). So:
--   * refunding from 'pending' needs no provider evidence (the transfer
--     never completed; the webhook / reconcile already checked the
--     provider before calling, and a 'pending' row cannot double-pay);
--   * refunding from 'successful' REQUIRES p_provider_status in
--     ('REVERSED', 'FAILED') — the caller must have verified with the
--     provider first (Monnify queryDisbursementStatus, or the
--     Flutterwave GET /v3/transfers lookup) and pass the provider's
--     status. Any other value — including a missing one — raises.
-- The edge function MUST verify with the provider first; this RPC only
-- checks that the evidence was supplied and is a terminal reversal /
-- failure. It cannot call the provider itself.
--
-- CALLERS THAT MUST PASS THE EVIDENCE: monnify-webhook's
-- REVERSED_DISBURSEMENT path calls failAndRefund(ref, ['pending',
-- 'successful']) after queryDisbursementStatus returns 'REVERSED' — it
-- must pass p_provider_status = 'REVERSED' (or its call now raises).
-- The ['pending']-only callers (FAILED_DISBURSEMENT, process-withdrawal
-- refundWithdrawal, reconcile-withdrawals) are unaffected.

-- p_provider_status: the provider's status for this transfer, as
-- verified by the caller BEFORE calling (Monnify disbursement summary
-- or Flutterwave transfer lookup). Required — and must be 'REVERSED'
-- or 'FAILED' — whenever 'successful' is among p_from_statuses (see
-- the header). A Flutterwave caller maps its statuses into this
-- vocabulary first (SUCCESSFUL -> 'SUCCESS', FAILED -> 'FAILED').
--
-- Drop the old 2-argument version first: CREATE OR REPLACE only
-- replaces a function with the SAME signature, so without this the old
-- refund_failed_withdrawal(text, text[]) — which refunds 'successful'
-- on the caller's word — would stay live alongside the new one.
drop function if exists public.refund_failed_withdrawal(text, text[]);
create or replace function public.refund_failed_withdrawal(p_reference text, p_from_statuses text[], p_provider_status text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx public.transactions%rowtype;
  v_provider_status text;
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

  -- Same transaction as the flip above: a crash can never leave the status
  -- changed without the refund. The refund goes back to the withdrawable
  -- balance (the withdrawal was debited from balance).
  update public.wallets
     set balance = balance + abs(v_tx.amount),
         updated_at = now()
   where id = v_tx.wallet_id;

  if not found then
    raise exception 'refund_failed_withdrawal: wallet % not found for reference %', v_tx.wallet_id, p_reference;
  end if;

  return jsonb_build_object(
    'id', v_tx.id,
    'wallet_id', v_tx.wallet_id,
    'amount', v_tx.amount,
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

-- ONE-TIME BACKFILL (run once, before deploying the new code): withdrawals
-- created before transaction_kind existed have no marker in metadata, so
-- the strict check above would never match them. Stamp them now.
--
-- CAUTION: do NOT blindly stamp every VENDI-% debit row. A reference prefix
-- alone does not prove a row is a withdrawal — a checkout or fee transaction
-- could match it. INSPECT first:
--   select id, user_id, amount, reference, title, metadata
--   from public.transactions
--   where type = 'debit'
--     and reference like 'VENDI-%'
--     and metadata->>'transaction_kind' is null;
-- Only stamp rows you can positively identify as withdrawals. The update
-- below narrows to rows whose metadata carries withdrawal-specific fields
-- (bank_code + account_number) — a checkout or fee transaction does not
-- have those. If any row in the inspection has neither field, do not stamp
-- it; investigate it first.
update public.transactions
   set metadata = coalesce(metadata, '{}'::jsonb) || '{"transaction_kind": "withdrawal"}'::jsonb
 where type = 'debit'
   and reference like 'VENDI-%'
   and metadata->>'transaction_kind' is null
   and metadata->>'bank_code' is not null
   and metadata->>'account_number' is not null;
