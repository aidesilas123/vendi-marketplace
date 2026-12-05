-- supabase_notes/reconcile-sweep-schedule.sql
--
-- Scheduled sweep for stuck withdrawals: calls the reconcile-withdrawals
-- edge function every 15 minutes with the CRON_SECRET, so pending
-- withdrawals older than 5 minutes get checked against Monnify and settled
-- (paid -> successful, failed/never sent -> refunded, unclear -> stays
-- pending for a human). The function caps at 20 rows per run, oldest first.
--
-- THE SECRET LIVES IN SUPABASE VAULT, NOT IN THIS FILE (audit N-L7).
-- The old version of this file embedded
--   'Authorization', 'Bearer <CRON_SECRET>'
-- in the cron.schedule call. A filled-in secret persists in the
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
--      Edge Functions -> Secrets. If the old filled-in version of this
--      file was ever shared or committed with the real value, ROTATE the
--      secret first (new value in Edge Functions secrets + a new vault
--      secret) — the old value may still sit in the old cron.job row
--      until that job is replaced (step 4 below replaces it).
--   3. Run this whole file once in the SQL editor. Re-runnable (it removes
--      any previous version of the job first, so it never duplicates —
--      and replacing the old job drops its old command text, including
--      any embedded secret it carried).
--   4. Check the job exists: the last query lists it. Then watch the
--      reconcile-withdrawals function logs on the next run. If a run fails
--      with "cron_secret not found in vault", step 2 was missed.
--   5. To stop it: select cron.unschedule('reconcile-withdrawals-sweep');
--   6. To change the interval, edit '*/15 * * * *' and re-run.
--
-- NOTE: reconcile-withdrawals has verify_jwt = false in config.toml, so the
-- gateway passes the Bearer <CRON_SECRET> header through to the function,
-- which checks it itself. Do NOT turn verify_jwt on for this function.
--
-- Requires the pg_cron, pg_net and supabase_vault extensions. Enable them
-- first in Dashboard -> Database -> Extensions if the CREATE EXTENSION
-- lines below are not allowed for your role.

create extension if not exists pg_cron;
create extension if not exists pg_net;
create extension if not exists "supabase_vault";

-- Remove any previous version of this job so re-runs don't duplicate it.
-- Guarded: cron.unschedule('name') ERRORS when the job doesn't exist yet,
-- so unschedule by id only where a matching job actually exists (a no-op
-- on the first run, removes the old job on re-runs).
select cron.unschedule(jobid) from cron.job where jobname = 'reconcile-withdrawals-sweep';

-- Each run reads the secret from Vault and builds the call dynamically,
-- so the secret never lands in cron.job. If the vault secret is missing
-- the job raises loudly (visible in the cron job run history) instead of
-- calling the function with a bad/empty Authorization header.
select cron.schedule(
  'reconcile-withdrawals-sweep',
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
      url := 'https://cmwhefqflopywessgcwh.supabase.co/functions/v1/reconcile-withdrawals',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_cron_secret
      ),
      body := '{}'::jsonb
    );
  end $do$;
  $job$
);

-- Confirm the job was created.
select jobname, schedule, active from cron.job where jobname = 'reconcile-withdrawals-sweep';
