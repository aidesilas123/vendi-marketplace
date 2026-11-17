-- supabase_notes/dispute-flow-schema.sql
--
-- Dispute-flow schema for the inspection-window + admin-mediated return flow
-- (built 2026-11-16). Run once in the SQL editor, BEFORE deploying the
-- new/changed edge functions (resolve-dispute, confirm-return).
--
-- 1) disputes.status gains 'awaiting_return': the admin has decided the
--    funds go to the buyer, the money stays held, and the seller must
--    collect the item and confirm in-app before the refund moves.
--    ALTER TYPE ... ADD VALUE cannot run inside a transaction block, so
--    this block only prints the statement (same pattern as
--    security-hardening.sql §1b) — run it as its OWN statement in the
--    SQL editor if the column is an enum. If the column is plain text,
--    there is nothing to run.
-- 2) disputes.last_nudged_at: when Vendi last reminded a party about an
--    open dispute (the reminder sweep + the admin nudge button). Lets the
--    dashboard show "last contacted" and stops the sweep re-nudging daily.
--
-- Re-runnable (the column add is IF NOT EXISTS; the DO block only
-- prints a notice when the value already exists).

do $$
declare
  v_schema text;
  v_type text;
  v_is_enum boolean;
  v_qualified text;
  v_has boolean;
begin
  select c.udt_schema, c.udt_name, (c.data_type = 'USER-DEFINED')
    into v_schema, v_type, v_is_enum
  from information_schema.columns c
  where c.table_schema = 'public'
    and c.table_name = 'disputes'
    and c.column_name = 'status';

  if v_type is null then
    raise notice 'disputes.status not found — check the disputes table exists before deploying confirm-return.';
    return;
  end if;

  if not v_is_enum then
    raise notice 'disputes.status is % (plain text) — ''awaiting_return'' needs no schema change.', v_type;
    return;
  end if;

  v_qualified := case when v_schema = 'public' then quote_ident(v_type)
    else quote_ident(v_schema) || '.' || quote_ident(v_type) end;

  select exists (
    select 1
    from pg_catalog.pg_enum e
    join pg_catalog.pg_type t on t.oid = e.enumtypid
    join pg_catalog.pg_namespace n on n.oid = t.typnamespace
    where n.nspname = v_schema and t.typname = v_type and e.enumlabel = 'awaiting_return'
  ) into v_has;

  if v_has then
    raise notice 'disputes.status enum % already accepts ''awaiting_return'' — nothing to do.', v_qualified;
  else
    raise notice 'disputes.status is enum % and lacks ''awaiting_return''. Run this as its OWN statement in the SQL editor (ALTER TYPE ... ADD VALUE cannot run inside a transaction block): ALTER TYPE % ADD VALUE IF NOT EXISTS ''awaiting_return'';', v_qualified, v_qualified;
  end if;
end $$;

alter table public.disputes
  add column if not exists last_nudged_at timestamptz;
