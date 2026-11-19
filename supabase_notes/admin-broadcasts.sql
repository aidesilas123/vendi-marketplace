-- supabase_notes/admin-broadcasts.sql
-- Run in the Supabase SQL editor (one-time setup for the admin
-- Broadcasts page's past-broadcasts list). Aide to run it himself.
--
-- WHY: notifications RLS only allows a user to SELECT their own rows
-- (notifications_select_own in rls-policies.sql), so the dashboard
-- cannot list past broadcasts — a broadcast writes one announcement
-- row per recipient, and the admin needs to read them all. This adds
-- an admin-only SELECT policy: an admin sees every notification row.
-- Non-admins are unaffected (their own-row policy still applies).
-- The send path itself needs no SQL — the broadcast edge function
-- writes with the service role, which bypasses RLS.

drop policy if exists "notifications_select_admin" on public.notifications;
create policy "notifications_select_admin" on public.notifications
  for select using (
    exists (
      select 1 from public.users
      where users.id = auth.uid()
        and users.is_admin = true
    )
  );

-- Verify (should return the announcement rows, newest first):
-- select title, body, route, created_at from public.notifications
--   where type = 'announcement' order by created_at desc limit 5;
