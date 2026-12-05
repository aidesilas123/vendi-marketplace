-- supabase_notes/admin-threads-unique.sql
--
-- N-L9: unique constraint on admin_threads (admin_id, user_id) — one
-- thread per (admin, user) pair, so concurrent admin-nudge-dispute
-- calls cannot mint two threads for the same pair. The edge function
-- now upserts on this pair (onConflict 'admin_id,user_id').
--
-- NOTE: the current table definition in supabase_notes/rls-policies.sql
-- (admin_threads section) already includes `unique (admin_id, user_id)`,
-- and get_or_create_admin_thread() already upserts on it. This file
-- exists for databases created from an older copy of that file, where
-- the table was created without the constraint. It is idempotent and
-- safe to re-run: it adds the constraint only when no unique
-- constraint on exactly (admin_id, user_id) exists yet.
--
-- If the ALTER fails with a unique-violation, duplicate (admin_id,
-- user_id) pairs already exist — find them first, then re-run:
--   select admin_id, user_id, count(*) from public.admin_threads
--   group by admin_id, user_id having count(*) > 1;
-- Keep the earliest row of each pair (lowest created_at) and delete
-- the rest (their messages reference the thread id, so re-point
-- messages.admin_thread_id to the kept row before deleting).
--
-- RUN: paste into the Supabase SQL editor and run as postgres.

do $$
begin
  if not exists (
    select 1
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public'
      and t.relname = 'admin_threads'
      and c.contype = 'u'
      and c.conkey::int[] = (
        select array_agg(a.attnum order by a.attnum)::int[]
        from pg_attribute a
        where a.attrelid = t.oid
          and a.attname in ('admin_id', 'user_id')
      )
  ) then
    alter table public.admin_threads
      add constraint admin_threads_admin_user_unique unique (admin_id, user_id);
  end if;
end $$;
