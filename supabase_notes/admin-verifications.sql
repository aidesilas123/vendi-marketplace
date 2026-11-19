-- supabase_notes/admin-verifications.sql
--
-- Admin read access for verification applications.
-- RUN IN THE SUPABASE SQL EDITOR (do not run from the app).
--
-- Today only `verifications_select_own` exists (user_id = auth.uid()),
-- so an admin sees an empty list on the Verifications page — not
-- because there are no applications, but because RLS hides them.
-- This policy lets any admin (users.is_admin = true) read every
-- application. Approving / rejecting still goes through the
-- admin-review-verification edge function (service role) — there is
-- deliberately NO client UPDATE policy on this table.
--
-- NOTE: the identical policy already exists in
-- supabase_notes/admin-read-policies.sql (section 3), alongside the
-- transactions / disputes / wallets admin-read policies. If that file
-- was already run live, this file is NOT needed — the list lights up
-- as soon as the page is deployed. Run this file only if
-- admin-read-policies.sql was never run: it is the same policy on its
-- own, so it can be run without re-running the other three.
--
-- The users SELECT policy in rls-policies.sql already lets any
-- authenticated user read id / is_admin, so the EXISTS subquery below
-- can see the caller's own users row.

drop policy if exists verifications_select_admin on public.verifications;
create policy verifications_select_admin
  on public.verifications
  for select
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.id = auth.uid() and u.is_admin
    )
  );
