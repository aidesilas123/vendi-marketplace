-- supabase_notes/is_admin.sql
-- Run in the Supabase SQL editor (one-time setup for the admin "Message user" button).
-- Draft prepared 2026-11-08; NOT yet run. Aide to run it himself.

-- 1. Flag on users. No is_admin column exists in the repo yet (checked 2026-11-08,
-- clone at fb04671: zero matches for is_admin).
alter table public.users
  add column if not exists is_admin boolean not null default false;

-- 2. Activate it for Aide's account only.
-- FILL IN: replace '<AIDE_AUTH_USER_ID>' with Aide's auth user UUID from
-- Supabase Dashboard -> Authentication -> Users (the id of his account).
-- Do NOT guess it; the wrong id would flag the wrong account.
update public.users
  set is_admin = true
  where id = '<AIDE_AUTH_USER_ID>';

-- 3. Verify (should return exactly one row, Aide's):
-- select id, username, full_name, is_admin from public.users where is_admin = true;

-- 4. BEFORE INSERT backstop (audit M-17): the UPDATE-only trigger in
-- rls-policies.sql (prevent_privilege_escalation) cannot stop an
-- INSERT that sets is_admin = true at row creation, and the
-- users_insert_own policy (id = auth.uid()) does not constrain
-- columns. The column grant in rls-policies.sql already excludes
-- is_admin from client INSERTs, so a client insert naming is_admin
-- fails on the grant — this trigger is the second layer, so a future
-- grant loosening cannot silently reopen it. Only the service role
-- (edge functions / admin tooling) or a direct database session with
-- no JWT at all (the admin in the SQL editor / psql, e.g. step 2 above)
-- may insert a row with is_admin = true. A client insert that omits
-- is_admin (the default false) passes through untouched.
create or replace function public.prevent_is_admin_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Service-role calls (edge functions) and direct database access (no
  -- JWT: the admin working in the SQL editor) are allowed through.
  if (auth.jwt() ->> 'role') = 'service_role' or auth.jwt() is null then
    return new;
  end if;
  if new.is_admin is true then
    raise exception 'users: is_admin can only be set by the service role';
  end if;
  return new;
end;
$$;

drop trigger if exists users_prevent_is_admin_insert on public.users;
create trigger users_prevent_is_admin_insert
  before insert on public.users
  for each row execute function public.prevent_is_admin_insert();

-- 5. Verify the backstop (run after this file; both must fail):
--   -- as a logged-in test user:
--   --   insert into public.users (id, username, is_admin)
--   --     values ('<own-auth-id>', 'x', true);   -- ERROR (no column
--   --     grant + trigger above)
--   --   update public.users set is_admin = true
--   --     where id = '<own-auth-id>';            -- ERROR (no column
--   --     grant + prevent_privilege_escalation in rls-policies.sql)

-- CHECK BEFORE SHIPPING (dashboard-side, not verifiable from the repo clone):
-- a) users UPDATE must not be open to any authenticated user, or anyone could
--    set their own is_admin = true. Confirm in Supabase -> Table Editor -> users
--    -> RLS policies that UPDATE is restricted (admin/service role only).
-- b) messages RLS: the "Message user" button plans to open /chats with a synthetic
--    ref (e.g. admin-<adminId>-<userId>) because admin chats have no transaction.
--    If the messages INSERT/SELECT policies require the sender to be a participant
--    of a real transactions row for that reference, the synthetic ref will fail
--    and the admin chat needs a different mechanism instead. Check the messages
--    policies in the dashboard before building on the synthetic ref.
