-- supabase_notes/add-verification-status-constraint.sql
--
-- Pins the allowed verifications.status spellings. The admin writes
-- 'stopped' on rejection, but the Flutterwave fee flow used to check
-- 'rejected', so the free retry could never trigger (audit N-H8). Only
-- these three spellings are ever written by any code path:
--   'pending'  — application filed, awaiting admin review
--   'approved' — admin approved
--   'stopped'  — admin rejected (the app maps this to its "rejected" screen)
-- 'rejected' is deliberately NOT allowed: one spelling only, so the two
-- flows cannot drift apart again. If a future flow needs a new status,
-- add it here AND to the isRejected normalisation in the fee functions.
--
-- Run once in the Supabase SQL editor. Idempotent: does nothing if the
-- constraint already exists. If it fails, a live row already carries a
-- status outside this set — find it first:
--   select status, count(*) from public.verifications group by status;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'verifications_status_check'
  ) THEN
    ALTER TABLE public.verifications
      ADD CONSTRAINT verifications_status_check
      CHECK (status IN ('pending', 'approved', 'stopped'));
  END IF;
END $$;
