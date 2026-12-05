-- supabase_notes/dispute-single-open.sql
--
-- One live dispute per order (audit H-02, part 3). A second dispute on
-- the same order used to brick resolve-dispute and confirm-return: both
-- loaded the dispute with .maybeSingle(), which errors when two rows
-- exist, so no admin decision and no return confirmation was possible
-- at all — and a return code minted for dispute #1 blocked every later
-- refund mint on the unique (transaction_ref, kind) key.
--
-- This partial unique index allows only ONE non-terminal dispute per
-- transaction_ref. 'resolved' and 'withdrawn' are terminal, so after a
-- dismiss (dispute -> 'resolved', escrow resumes 'pending') or a
-- cancel (dispute -> 'withdrawn') the buyer can still raise a fresh
-- dispute while the window is running — the index only blocks a second
-- LIVE one.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- PRECONDITION: if the live DB already has two non-terminal disputes
-- for one transaction_ref, this CREATE fails — resolve those rows first
-- (decide or withdraw the older one) and re-run. Re-runnable.
create unique index if not exists disputes_one_open_per_transaction
  on public.disputes (transaction_ref)
  where status in ('open', 'under_review', 'awaiting_return');
