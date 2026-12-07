-- supabase_notes/handover-verify-atomic.sql
--
-- Atomic handover-code verify (audit round 2, MEDIUM).
--
-- WHY: confirm-handover used to read the code row, compare the code
-- in the edge function, and then call increment_handover_attempts to
-- count a wrong guess. The increment itself was atomic, but the
-- compare and the increment were two separate steps: parallel
-- guesses could interleave with a code refresh (an expired code being
-- re-minted, or the code being burned by a correct guess on another
-- request) so a wrong guess could be counted against the wrong code
-- generation, or a correct guess and a wrong guess could both be
-- judged against the same stale read. The compare and the increment
-- must happen in one database step, under one row lock.
--
-- WHAT THIS DOES: public.verify_handover_code(p_code_id, p_code) is
-- the ONLY verify path confirm-handover uses now. Inside one function
-- call (one transaction) it locks the code row FOR UPDATE - parallel
-- guesses on the same code serialise on that lock - then checks, in
-- order: the row exists, the code is not already used, the code has
-- not expired, the code is not already locked (5 attempts), and the
-- supplied code matches. On a match it returns result 'ok' and does
-- NOT increment the counter. On a mismatch it increments attempts by
-- exactly one (attempts = attempts + 1, guarded by attempts < 5) and
-- returns result 'wrong' with the new attempt count. The caller
-- (confirm-handover) never reads the stored code and never decides
-- the outcome from a separately-read counter: the returned jsonb is
-- the decision.
--
-- RETURN VALUE (jsonb): one object with keys:
--   result: 'ok' | 'wrong' | 'locked' | 'used' | 'expired' |
--     'not_found'
--   attempts: the attempt count after this call (present for 'ok',
--     'wrong' and 'locked'; the count the lockout is judged on)
-- A 'locked' result means attempts already reached 5 before this
-- call, or the increment found the row already locked: no further
-- guess is counted.
--
-- NOTE ON CONSTANT-TIME COMPARE: the old edge function compared the
-- code in JavaScript with a constant-time loop. That is not possible
-- once the compare moves into Postgres (text equality is not
-- constant-time), and it is not needed here: the code is 6 digits,
-- the lockout caps an attacker at 5 guesses per code generation, and
-- the per-user / per-order / per-IP rate limits in confirm-handover
-- still apply. A timing leak across 6 digits with 5 guesses buys an
-- attacker nothing. Atomicity is the property that matters, and the
-- row lock is what provides it.
--
-- WHAT IT DOES NOT CHANGE: increment_handover_attempts stays in
-- place, untouched, for confirm-return (the return-code path still
-- uses the old read-then-increment pattern). This file adds one new
-- function; it does not replace or drop anything. The 5-attempt
-- limit (MAX_CODE_ATTEMPTS in confirm-handover) is unchanged, and
-- the 7-day forward-code expiry is unchanged.
--
-- RUN: paste into the Supabase SQL editor and run as postgres, BEFORE
-- deploying the new confirm-handover. Idempotent - safe to re-run
-- (CREATE OR REPLACE FUNCTION, unconditional revoke / grant).
-- PRECONDITION: public.handover_codes must exist (handover-codes.sql).
-- VERIFY after running, as the service role / postgres:
--   select public.verify_handover_code('<code-id>', '000000');
-- must return {"result": "wrong", "attempts": 1} on the first wrong
-- guess, and the attempts column on the row must have moved by
-- exactly one. Five wrong guesses in a row must return 'locked' on
-- the sixth call, and a correct code must return 'ok' without
-- incrementing attempts.

create or replace function public.verify_handover_code(p_code_id uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_attempts integer;
begin
  if p_code_id is null then
    raise exception 'code id is required';
  end if;
  if p_code is null or length(trim(p_code)) = 0 then
    raise exception 'code is required';
  end if;

  -- Lock the row first: every parallel guess on this code waits here,
  -- so the checks and the increment below run one at a time and no
  -- two guesses can be judged against the same stale state.
  select id, code, attempts, used_at, expires_at
    into v_row
    from public.handover_codes
    where id = p_code_id
    for update;

  if not found then
    return jsonb_build_object('result', 'not_found');
  end if;
  if v_row.used_at is not null then
    return jsonb_build_object('result', 'used', 'attempts', v_row.attempts);
  end if;
  if v_row.expires_at is not null and v_row.expires_at <= now() then
    return jsonb_build_object('result', 'expired', 'attempts', v_row.attempts);
  end if;
  if v_row.attempts >= 5 then
    return jsonb_build_object('result', 'locked', 'attempts', v_row.attempts);
  end if;

  -- The compare and the increment, in this one locked step. A match
  -- increments nothing; a mismatch increments by exactly one and the
  -- RETURNING count is the only count the caller trusts.
  if v_row.code = trim(p_code) then
    return jsonb_build_object('result', 'ok', 'attempts', v_row.attempts);
  end if;

  update public.handover_codes
  set attempts = attempts + 1
  where id = p_code_id
    and attempts < 5
  returning attempts into v_attempts;

  if not found then
    return jsonb_build_object('result', 'locked', 'attempts', 5);
  end if;
  if v_attempts >= 5 then
    return jsonb_build_object('result', 'locked', 'attempts', v_attempts);
  end if;
  return jsonb_build_object('result', 'wrong', 'attempts', v_attempts);
end;
$$;

revoke execute on function public.verify_handover_code(uuid, text) from public, anon, authenticated;
grant execute on function public.verify_handover_code(uuid, text) to service_role;
