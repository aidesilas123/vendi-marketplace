-- supabase_notes/dispute-flow-schedule.sql
--
-- Scheduled jobs for the inspection-window dispute flow (built 2026-11-16).
--
--   1. release-due-escrows-sweep (every 15 min): releases escrows whose
--      24-hour inspection window expired with no dispute. The ONLY
--      automatic release path.
--   2. dispute-reminder-sweep (every 6 hours): nudges the seller on
--      disputes stuck in 'awaiting_return' for more than 24 hours (a
--      message in the admin thread + a push). The money never moves here.
--
-- HOW TO RUN (SQL editor only):
--   1. Set CRON_SECRET in Dashboard -> Edge Functions -> Secrets (already
--      done for the reconcile sweep — same secret).
--   2. Replace <CRON_SECRET> below with the real value (both jobs).
--   3. Deploy the two functions first (release-due-escrows and
--      dispute-reminder-sweep, verify_jwt = false in config.toml).
--   4. Run this whole file once in the SQL editor. Re-runnable (it
--      removes any previous version of each job first, so it never
--      duplicates).
--   5. Check the jobs exist: the last query lists them. Then watch the
--      function logs on the next run.
--   6. To stop one: select cron.unschedule('release-due-escrows-sweep');
--      select cron.unschedule('dispute-reminder-sweep');
--
-- NEVER commit the filled-in version (it contains the secret). This file
-- with the <CRON_SECRET> placeholder is safe to commit.
--
-- Requires the pg_cron and pg_net extensions. Enable them first in
-- Dashboard -> Database -> Extensions if the CREATE EXTENSION lines
-- below are not allowed for your role.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Remove any previous version of these jobs so re-runs don't duplicate them.
select cron.unschedule(jobid) from cron.job where jobname = 'release-due-escrows-sweep';
select cron.unschedule(jobid) from cron.job where jobname = 'dispute-reminder-sweep';

select cron.schedule(
  'release-due-escrows-sweep',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := 'https://cmwhefqflopywessgcwh.supabase.co/functions/v1/release-due-escrows',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer <CRON_SECRET>'
    ),
    body := '{}'::jsonb
  );
  $$
);

select cron.schedule(
  'dispute-reminder-sweep',
  '0 */6 * * *',
  $$
  select net.http_post(
    url := 'https://cmwhefqflopywessgcwh.supabase.co/functions/v1/dispute-reminder-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer <CRON_SECRET>'
    ),
    body := '{}'::jsonb
  );
  $$
);

-- Confirm the jobs were created.
select jobname, schedule, active from cron.job where jobname in ('release-due-escrows-sweep', 'dispute-reminder-sweep');
