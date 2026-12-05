-- supabase_notes/dispute-flow-schema.sql
--
-- Dispute-flow schema for the inspection-window + admin-mediated return flow
-- (built 2026-11-16). Run once in the SQL editor, BEFORE deploying the
-- new/changed edge functions (resolve-dispute, confirm-return).
--
-- 1) disputes.status gains 'awaiting_return': the admin has decided the
--    funds go to the buyer, the money stays held, and the seller must
--    collect the item and confirm in-app before the refund moves.
--    'withdrawn' is the second value: cancel-dispute marks a cancelled
--    dispute 'withdrawn' (security-hardening.sql §1b covers the same
--    value with a notice-only block — the executable ALTER lives here).
--    ALTER TYPE ... ADD VALUE cannot run inside a transaction block, so
--    the two ALTERs at the bottom of this file are SEPARATE executable
--    statements: run them as their own statements in the SQL editor,
--    NOT wrapped in BEGIN ... COMMIT, and not as part of a multi-
--    statement transaction. If disputes.status is plain text (not an
--    enum), the DO block below says so and there is nothing to run —
--    skip the ALTERs. If the column is an enum, the ALTERs below are
--    what makes resolve-dispute's refund path and cancel-dispute work:
--    without them, both fail at the status update and every case
--    biases toward the seller (audit M-25).
-- 2) disputes.last_nudged_at: when Vendi last reminded a party about an
--    open dispute (the reminder sweep + the admin nudge button). Lets the
--    dashboard show "last contacted" and stops the sweep re-nudging daily.
--
-- Re-runnable (the column add is IF NOT EXISTS; the check below is a
-- plain SELECT; the ALTERs are IF NOT EXISTS).
--
-- FIXED 2026-12-04: the old version used a DO $$ block to print the
-- check as notices, but the SQL editor splits the block at its inner
-- semicolons and runs the FOREACH line as plain SQL, which fails with
-- 42601. The check is now a plain SELECT (same answer, no DO block),
-- so the whole file can be pasted and run at once.

-- CHECK FIRST (read the result before the ALTERs below):
--   data_type = 'USER-DEFINED' means disputes.status is an enum: run
--   the two ALTERs at the bottom, one at a time.
--   data_type = 'text' means it is plain text: skip both ALTERs.
--   existing_values lists the values the enum already accepts.
select c.data_type, c.udt_name,
  (select string_agg(e.enumlabel, ', ' order by e.enumsortorder)
     from pg_catalog.pg_enum e
     join pg_catalog.pg_type t on t.oid = e.enumtypid
    where t.typname = c.udt_name) as existing_values
from information_schema.columns c
where c.table_schema = 'public'
  and c.table_name = 'disputes'
  and c.column_name = 'status';

alter table public.disputes
  add column if not exists last_nudged_at timestamptz;

-- ======================================================================
-- Enum values — RUN THESE AS THEIR OWN STATEMENTS.
-- ALTER TYPE ... ADD VALUE cannot run inside a transaction block, so
-- each line below must execute on its own (the Supabase SQL editor runs
-- each statement separately — paste one line, run it, then the next;
-- do NOT wrap them in BEGIN ... COMMIT). IF NOT EXISTS makes them safe
-- to re-run. These assume the enum is named dispute_status in the
-- public schema (the name the check above prints — if it printed a
-- different qualified name, use that name here instead). Skip both
-- lines if disputes.status is plain text (the check above says so).
-- ======================================================================
alter type dispute_status add value if not exists 'awaiting_return';
alter type dispute_status add value if not exists 'withdrawn';
