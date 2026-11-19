-- supabase_notes/add-dispute-internal-notes.sql
--
-- The admin's private scratchpad on a dispute. internal_notes is NEVER
-- sent to the buyer or seller — it is only shown on the admin disputes
-- page. It is separate from admin_notes, which is the written reason
-- for a decision (resolve-dispute) and can be quoted to the parties.
-- Saved by the admin-dispute-note edge function (admin-only).
--
-- Run once in the Supabase SQL editor.
alter table disputes
  add column if not exists internal_notes text;
