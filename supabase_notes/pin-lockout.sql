-- supabase_notes/pin-lockout.sql
--
-- PIN brute-force lockout state for manage-pin (finding 4).
-- One row per user. Only the service role (edge functions) may touch it;
-- there are deliberately NO client policies, so no logged-in user can read
-- or reset anyone's attempt count.
-- Run once in the SQL editor. Re-runnable.

create table if not exists public.pin_attempts (
  user_id uuid primary key,
  attempts integer not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.pin_attempts add column if not exists attempts integer not null default 0;
alter table public.pin_attempts add column if not exists locked_until timestamptz;
alter table public.pin_attempts add column if not exists updated_at timestamptz not null default now();
-- Escalation level: how many times this user has been locked out.
-- manage-pin reads it (via record_pin_attempt's return) for logging, and
-- an admin resets it with reset_pin_lockout below. A successful PIN
-- verify also resets it, because manage-pin deletes the whole row.
alter table public.pin_attempts add column if not exists lockout_count integer not null default 0;

alter table public.pin_attempts enable row level security;

-- No client policies on purpose: with RLS on and no policy, authenticated/anon
-- get nothing; the service role (manage-pin) bypasses RLS and can read/write.
drop policy if exists "pin_attempts_select_own" on public.pin_attempts;
drop policy if exists "pin_attempts_all_own" on public.pin_attempts;
drop policy if exists "pin_attempts_insert_own" on public.pin_attempts;
drop policy if exists "pin_attempts_update_own" on public.pin_attempts;
drop policy if exists "pin_attempts_delete_own" on public.pin_attempts;

-- Atomic failed-attempt recording (review issue 1).
-- The old manage-pin read the count, added one, and upserted it — two
-- simultaneous guesses could read the count and overwrite each other,
-- letting more than 5 guesses through before the lockout. This single
-- statement increments atomically (the row is locked during the upsert),
-- so concurrent guesses can never lose a count.
-- Lockout rule: 5 consecutive failures locks the PIN, and the lockout
-- ESCALATES with repeated lockouts — 1st lockout 15 minutes, 2nd 1 hour,
-- 3rd and later 24 hours. The level is the lockout_count column: it is
-- incremented only when a NEW lock is applied (a failure while already
-- locked keeps the existing lock and does not extend it or raise the
-- level), and it is cleared when the row is deleted (successful verify,
-- or an admin reset via reset_pin_lockout). After a lock expires, the
-- attempts counter is still >= 5, so the next failure re-locks
-- immediately — at the next escalation level.
-- A successful verify clears the row (manage-pin deletes it).
-- Returns attempts, locked_until, lockout_count and lock_minutes
-- (remaining minutes on the lock, null when not locked) so manage-pin can
-- report the actual lock duration in its 429 message.
create or replace function public.record_pin_attempt(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempts integer;
  v_locked_until timestamptz;
  v_lockout_count integer;
  v_lock_minutes integer;
begin
  insert into public.pin_attempts (user_id, attempts, locked_until, lockout_count, updated_at)
  values (p_user_id, 1, null, 0, now())
  on conflict (user_id) do update
    set attempts = public.pin_attempts.attempts + 1,
        lockout_count = case
          when public.pin_attempts.locked_until is not null
           and public.pin_attempts.locked_until > now()
            then public.pin_attempts.lockout_count
          when public.pin_attempts.attempts + 1 >= 5
            then public.pin_attempts.lockout_count + 1
          else public.pin_attempts.lockout_count
        end,
        locked_until = case
          when public.pin_attempts.locked_until is not null
           and public.pin_attempts.locked_until > now()
            then public.pin_attempts.locked_until
          when public.pin_attempts.attempts + 1 >= 5
            then now() + (case public.pin_attempts.lockout_count + 1
              when 1 then interval '15 minutes'
              when 2 then interval '1 hour'
              else interval '24 hours' end)
          else null
        end,
        updated_at = now()
  returning attempts, locked_until, lockout_count into v_attempts, v_locked_until, v_lockout_count;

  v_lock_minutes := case
    when v_locked_until is null then null
    else greatest(1, ceil(extract(epoch from (v_locked_until - now())) / 60))::integer
  end;

  return jsonb_build_object(
    'attempts', v_attempts,
    'locked_until', v_locked_until,
    'lockout_count', v_lockout_count,
    'lock_minutes', v_lock_minutes
  );
end;
$$;

-- Service role only (manage-pin). The PUBLIC default grant is revoked too:
-- revoking from anon/authenticated alone does NOT remove it.
revoke all on function public.record_pin_attempt(uuid) from public, anon, authenticated;
grant execute on function public.record_pin_attempt(uuid) to service_role;

-- Admin reset for a locked-out user: clears the attempts, the lock and the
-- escalation level (lockout_count) in one step, so the user can try again
-- immediately. Service role only — the admin dashboard calls it through a
-- service-role edge function, never from the client. (A successful PIN
-- verify does the same thing by deleting the row in manage-pin.)
create or replace function public.reset_pin_lockout(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.pin_attempts where user_id = p_user_id;
end;
$$;

revoke all on function public.reset_pin_lockout(uuid) from public, anon, authenticated;
grant execute on function public.reset_pin_lockout(uuid) to service_role;
