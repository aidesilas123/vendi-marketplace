-- supabase_notes/admin-audit-log.sql
--
-- Admin audit log (audit L10): who did what, to whom, when. Today
-- there is NO audit trail anywhere (grep: zero hits) — admin-update-fee
-- can move the global fee 0–10% in one call with no record and no
-- second approval. This file is the SQL half: the table + RLS. The
-- EDGE-FUNCTION half (writing a row on every admin action — fee
-- changes, dispute resolves, verification reviews, listing deletes /
-- warns, broadcasts) belongs to another worker; nothing in this file
-- calls an edge function, and no edge function is changed here.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- Idempotent — safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS /
-- unconditional revoke/grant). Verify after running: as a logged-in
-- non-admin, `select * from public.admin_audit_log;` returns 0 rows;
-- as an admin it returns rows (once edge functions start writing
-- them); a client insert fails.
--
-- WHAT A ROW MEANS:
--   admin_id    — the admin's auth user id (users.id).
--   action      — what happened, e.g. 'fee.change', 'dispute.resolve',
--                 'verification.approve', 'listing.delete',
--                 'broadcast.send'. Free text, namespaced with a dot so
--                 the dashboard can filter by prefix. The edge
--                 functions own the vocabulary — keep it stable once
--                 they start writing.
--   target_type — what was acted on, e.g. 'institution_settings',
--                 'dispute', 'verification', 'product', 'user'.
--   target_id   — the acted-on row's id (text, so uuids and slugs both
--                 fit). NULL when the action has no single target.
--   details     — jsonb, the before/after that makes the row useful
--                 (e.g. {"old_fee_percent": 4, "new_fee_percent": 3}).
--                 Never put a secret in details.
--   created_at  — server timestamp, never client-supplied.
--
-- WHAT THIS DOES NOT DO:
--   * It does NOT require a second approval for fee changes (the audit
--     asks for that too) — that is a product decision for the admin
--     dashboard, not a table.
--   * It does NOT backfill history: there is no history to backfill.
--   * Rows are append-only from the client side: no client UPDATE /
--     DELETE policy, so an admin cannot rewrite their own trail from
--     the app (service role can still correct a row from the dashboard
--     / SQL editor if one is ever written wrong).

create table if not exists public.admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null,
  action text not null,
  target_type text,
  target_id text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Newest-first reads are the only access pattern.
create index if not exists admin_audit_log_created_idx
  on public.admin_audit_log (created_at desc);
create index if not exists admin_audit_log_admin_idx
  on public.admin_audit_log (admin_id, created_at desc);

alter table public.admin_audit_log enable row level security;

-- SELECT: admins only (public_profiles.is_admin). The check reads
-- public_profiles, NOT users: revoke-is-admin-select.sql (run live
-- 2026-12-03) removed SELECT on users.is_admin for
-- anon/authenticated, so a policy subquery on users.is_admin can no
-- longer see the column and would deny every admin read.
-- public_profiles.is_admin is readable by anon/authenticated
-- (verified 2026-12-03).
drop policy if exists "admin_audit_log_select_admin" on public.admin_audit_log;
create policy "admin_audit_log_select_admin" on public.admin_audit_log
  for select
  to authenticated
  using (
    exists (
      select 1 from public.public_profiles p
      where p.id = auth.uid() and p.is_admin
    )
  );

-- NO client INSERT / UPDATE / DELETE policies on purpose. Rows are
-- written by edge functions with the service role (which bypasses
-- RLS); a client row would be self-reported and worthless as an audit
-- trail. The drops below remove any such policy live when this file
-- is re-run.
drop policy if exists "admin_audit_log_insert_own" on public.admin_audit_log;
drop policy if exists "admin_audit_log_update_own" on public.admin_audit_log;
drop policy if exists "admin_audit_log_delete_own" on public.admin_audit_log;

-- Grants: SELECT only, to authenticated (the policy narrows it to
-- admins). Revoke ALL first so no older table-level grant survives
-- underneath. The service role is untouched and bypasses RLS.
revoke all on public.admin_audit_log from anon, authenticated;
grant select on public.admin_audit_log to authenticated;
