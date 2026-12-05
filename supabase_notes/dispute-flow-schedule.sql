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
-- THE SECRET LIVES IN SUPABASE VAULT, NOT IN THIS FILE (audit N-L7).
-- The old version of this file embedded
--   'Authorization', 'Bearer <CRON_SECRET>'
-- in the cron.schedule calls. A filled-in secret persists in the
-- cron.job row (anyone who can read cron.job can read it), so the
-- secret is now read at each run from vault.decrypted_secrets and this
-- file contains no secret at all — safe to commit as-is.
--
-- HOW TO RUN (SQL editor only):
--   1. Enable Vault if it is not already: Dashboard -> Database ->
--      Extensions -> supabase_vault (or run
--      `create extension if not exists "supabase_vault";`).
--   2. Create the secret ONCE (run in the SQL editor with the REAL
--      value — never paste it into this file, never commit it):
--        select vault.create_secret('<the CRON_SECRET value>', 'cron_secret');
--      The CRON_SECRET is the same shared secret already in Dashboard ->
--      Edge Functions -> Secrets (already set for the reconcile sweep).
--      If the old filled-in version of this file was ever shared or
--      committed with the real value, ROTATE the secret first (new value
--      in Edge Functions secrets + a new vault secret) — the old value
--      may still sit in the old cron.job row until that job is replaced
--      (step 4 below replaces it).
--   3. Deploy the two functions first (release-due-escrows and
--      dispute-reminder-sweep, verify_jwt = false in config.toml).
--   4. Run this whole file once in the SQL editor. Re-runnable (it
--      removes any previous version of each job first, so it never
--      duplicates — and replacing the old job drops its old command
--      text, including any embedded secret it carried).
--   5. Check the jobs exist: the last query lists them. Then watch the
--      function logs on the next run. If a run fails with
--      "cron_secret not found in vault", step 2 was missed.
--   6. To stop one: select cron.unschedule('release-due-escrows-sweep');
--      select cron.unschedule('dispute-reminder-sweep');
--
-- Requires the pg_cron, pg_net and supabase_vault extensions. Enable
-- them first in Dashboard -> Database -> Extensions if the CREATE
-- EXTENSION lines below are not allowed for your role.

create extension if not exists pg_cron;
create extension if not exists pg_net;
create extension if not exists "supabase_vault";

-- Remove any previous version of these jobs so re-runs don't duplicate them.
select cron.unschedule(jobid) from cron.job where jobname = 'release-due-escrows-sweep';
select cron.unschedule(jobid) from cron.job where jobname = 'dispute-reminder-sweep';

-- Each run reads the secret from Vault and builds the call dynamically,
-- so the secret never lands in cron.job. If the vault secret is missing
-- the job raises loudly (visible in the cron job run history) instead of
-- calling the function with a bad/empty Authorization header.
select cron.schedule(
  'release-due-escrows-sweep',
  '*/15 * * * *',
  $job$
  do $do$
  declare
    v_cron_secret text;
  begin
    select decrypted_secret into v_cron_secret
      from vault.decrypted_secrets
      where name = 'cron_secret';
    if v_cron_secret is null then
      raise exception 'cron_secret not found in vault.decrypted_secrets — create it first: select vault.create_secret(''<secret>'', ''cron_secret'');';
    end if;
    perform net.http_post(
      url := 'https://cmwhefqflopywessgcwh.supabase.co/functions/v1/release-due-escrows',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_cron_secret
      ),
      body := '{}'::jsonb
    );
  end $do$;
  $job$
);

select cron.schedule(
  'dispute-reminder-sweep',
  '0 */6 * * *',
  $job$
  do $do$
  declare
    v_cron_secret text;
  begin
    select decrypted_secret into v_cron_secret
      from vault.decrypted_secrets
      where name = 'cron_secret';
    if v_cron_secret is null then
      raise exception 'cron_secret not found in vault.decrypted_secrets — create it first: select vault.create_secret(''<secret>'', ''cron_secret'');';
    end if;
    perform net.http_post(
      url := 'https://cmwhefqflopywessgcwh.supabase.co/functions/v1/dispute-reminder-sweep',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_cron_secret
      ),
      body := '{}'::jsonb
    );
  end $do$;
  $job$
);

-- Confirm the jobs were created.
select jobname, schedule, active from cron.job where jobname in ('release-due-escrows-sweep', 'dispute-reminder-sweep');
