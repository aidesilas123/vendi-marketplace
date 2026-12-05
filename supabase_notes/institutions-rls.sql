-- supabase_notes/institutions-rls.sql
--
-- Row-Level Security for public.institutions (audit M-21). Until now
-- the table had no stated access control at all: no RLS, no policy,
-- no grant in rls-policies.sql, and add-buk-institution.sql only flips
-- institution_settings rows. Run this before the BUK launch — the /buk
-- landing page and the institution picker both read this table.
--
-- ASSUMPTION — the institutions table definition is NOT in the repo
-- (no institutions.sql exists; useInstitutions.ts is the only evidence
-- of its shape). This file is written against exactly the columns that
-- hook reads, and no others:
--   id text, name text, short_name text, campuses text[], is_active boolean
-- (src/shared/hooks/useInstitutions.ts: id, name, short_name, campuses,
-- is_active — selected with `.select('id, name, short_name, campuses,
-- is_active')`). If the live table carries extra columns, this file
-- does not touch them — but re-check the SELECT grant below before
-- adding any sensitive column to the table. If the table does not
-- exist yet, the DO block at the top fails loudly with what to do
-- instead of a bare "relation does not exist".
--
-- WHAT THE APP LEGITIMATELY DOES (verified against the clone):
--   * useInstitutions.ts reads EVERY row, anon included (the signup /
--     complete-profile pickers and the badges resolve against all of
--     them — an inactive institution's stored id must still show its
--     name after it is switched off, so the SELECT policy cannot be
--     "active rows only"; the hook filters is_active client-side for
--     the pickers). The table carries only public directory data — no
--     secrets, no per-user data — so a public read of all rows is the
--     right policy, matching platform_settings (public read, no client
--     writes).
--   * NO client writes anywhere: institutions are switched on/off and
--     added from the admin dashboard / SQL editor, through the service
--     role. There is deliberately NO client INSERT / UPDATE / DELETE
--     policy here.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- Idempotent — safe to re-run (DROP POLICY IF EXISTS, unconditional
-- revoke/grant). Verify after running: the institution picker still
-- lists ABU (and BUK once active); as a logged-in test user,
--   update public.institutions set is_active = false where id = 'abu';
-- must fail (0 rows / no policy).

do $$
begin
  if not exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'institutions'
  ) then
    raise exception 'public.institutions does not exist yet — create it first (id text, name text, short_name text, campuses text[], is_active boolean), e.g. from the admin dashboard / SQL editor, then re-run this file. The row for BUK is: id ''buk'', name ''Bayero University Kano'', short_name ''buk'', campuses {''New Campus (Main)'', ''Old Campus'', ''AKTH''}, is_active true.';
  end if;
end $$;

alter table public.institutions enable row level security;

-- SELECT: public (anon + authenticated), all rows. See the header for
-- why inactive rows stay readable (badge resolution) and why this is
-- safe (directory data only, no sensitive columns).
drop policy if exists "institutions_select_public" on public.institutions;
create policy "institutions_select_public" on public.institutions
  for select using (true);

-- NO client INSERT / UPDATE / DELETE policies on purpose: institutions
-- change only via the service role (admin dashboard / SQL editor).
-- The drops below remove any such policy live when this file is re-run.
drop policy if exists "institutions_insert_admin" on public.institutions;
drop policy if exists "institutions_update_admin" on public.institutions;
drop policy if exists "institutions_delete_admin" on public.institutions;

-- Grants: SELECT only, matching the policy. Revoke ALL first so no
-- older table-level grant survives underneath (same pattern as the
-- users grants in rls-policies.sql and revoke-sensitive-grants.sql).
-- The service role is untouched by this revoke and bypasses RLS.
revoke all on public.institutions from anon, authenticated;
grant select on public.institutions to anon, authenticated;
