-- supabase_notes/university-id-lock.sql
--
-- Lock users.university_id after it is set (audit round 2, MEDIUM).
--
-- WHY: a user's institution drives the feed scope, the per-institution
-- fee and the promo flag, and every listing copies university_id from
-- the seller profile (see src/features/seller/actions.ts, which reads
-- users.university_id and writes it uppercased onto products, and
-- supabase_notes/products-paid-columns-trigger.sql, which forces
-- products.university_id to the seller's institution on INSERT and
-- blocks changing it on UPDATE). If a user could change their own
-- university_id at will, they could jump to an institution with a
-- lower fee or an active launch promo, and their old listings would
-- sit under the wrong institution. The value must therefore be set
-- once (at signup / complete-profile) and then be immutable for the
-- user.
--
-- WHAT THIS DOES: a BEFORE UPDATE trigger on public.users that rejects
-- any UPDATE changing university_id once the old value is non-null.
-- The comparison is case-insensitive (users store it lowercase,
-- products store it uppercased), so 'abu' -> 'ABU' is not a change.
-- Setting it for the first time (old value NULL) is still allowed,
-- so signup and complete-profile keep working.
--
-- ESCAPE HATCHES (the only callers that may change it after it is set):
--   * the service role (edge functions / admin tooling, JWT role =
--     'service_role');
--   * a direct database session with no JWT at all (the admin working
--     in the SQL editor / psql);
--   * an admin user (the caller's own users row has is_admin = true).
-- Every other caller gets an exception and the UPDATE is rolled back.
-- This mirrors the escape hatches in prevent_privilege_escalation
-- (rls-policies.sql), which guards is_admin / is_verified /
-- average_rating / total_reviews the same way.
--
-- WHAT THIS DOES NOT DO:
--   * It does NOT change the column grants in rls-policies.sql.
--     university_id stays in the authenticated UPDATE grant, because
--     complete-profile sets it through the client on first save. The
--     trigger is the backstop that makes the grant safe: a client
--     UPDATE that tries to change an already-set value fails here.
--   * It does NOT touch listings. New listings still copy
--     university_id from the seller profile (actions.ts +
--     products-paid-columns-trigger.sql, unchanged). Only the user's
--     own university_id is locked.
--   * It does NOT stop an admin from fixing a wrongly-set institution:
--     use the SQL editor (no JWT) or an admin account.
--
-- APP COMPANION FIX (included in this batch):
-- src/app/profile/edit/page.tsx no longer sends university_id in its
-- users UPDATE in handleSaveProfile (the rendered form shows no
-- institution picker, so the field was only ever sent back unchanged).
-- With this trigger in place, sending it back could fail the whole
-- save if it ever differed, so it is dropped from the payload.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- Idempotent - safe to re-run (CREATE OR REPLACE FUNCTION, DROP
-- TRIGGER IF EXISTS before CREATE TRIGGER).
-- VERIFY after running, as a logged-in test user with university_id
-- already set:
--   update public.users set university_id = 'buk' where id = '<own-id>';
-- must fail with 'users: university_id is locked...'. And as postgres
-- in the SQL editor the same UPDATE must succeed (no-JWT hatch).
-- Also verify a fresh user with university_id NULL can still set it
-- once through complete-profile.

create or replace function public.prevent_university_id_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean := false;
begin
  -- No change, or first set: always allowed. Only a change away from
  -- an already-set value is locked.
  if old.university_id is null then
    return new;
  end if;
  if lower(old.university_id) is not distinct from lower(new.university_id) then
    return new;
  end if;

  -- Service-role calls (edge functions) and direct database access (no
  -- JWT: the admin working in the SQL editor) are allowed through.
  if (auth.jwt() ->> 'role') = 'service_role' or auth.jwt() is null then
    return new;
  end if;

  -- An admin may change any user's institution (including their own).
  -- auth.uid() is the caller; the lookup reads the caller's own row.
  -- A caller with no users row (or is_admin false) is not an admin.
  select exists (
    select 1 from public.users u
    where u.id = auth.uid()
      and u.is_admin is true
  ) into v_is_admin;
  if v_is_admin then
    return new;
  end if;

  raise exception 'users: university_id is locked once set - only an admin can change it';
end;
$$;

drop trigger if exists users_prevent_university_id_change on public.users;
create trigger users_prevent_university_id_change
  before update on public.users
  for each row execute function public.prevent_university_id_change();
