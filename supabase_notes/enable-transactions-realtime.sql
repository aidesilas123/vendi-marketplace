-- supabase_notes/enable-transactions-realtime.sql
--
-- Add the transactions table to the Realtime publication so the admin
-- dashboard's Money panel updates the moment a transaction lands (new
-- escrow, release, refund) instead of waiting for the 30-second poll.
--
-- Safe to run more than once: it only adds the table when it is not
-- already in the publication. Run it in the SQL editor, then reload
-- the admin dashboard. If Realtime is not enabled for this project,
-- the panel still stays fresh via its 30s interval — this step is an
-- upgrade, not a requirement.

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'transactions'
  ) then
    execute 'alter publication supabase_realtime add table public.transactions';
    raise notice 'added public.transactions to supabase_realtime';
  else
    raise notice 'public.transactions is already in supabase_realtime';
  end if;
end $$;
