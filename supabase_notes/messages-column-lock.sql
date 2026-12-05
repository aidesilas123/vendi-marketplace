-- supabase_notes/messages-column-lock.sql
--
-- ChatGPT weekly security review, Medium (messages RLS gap): the receiver
-- may UPDATE any column of messages sent to them, including content and
-- sender_id, for the first 30 minutes. The RLS update policies split by
-- party (sender / receiver) but RLS cannot restrict WHICH columns an
-- UPDATE touches, and the existing messages_edit_window trigger only
-- blocks content/is_deleted changes AFTER 30 minutes. So inside the
-- window the receiver could rewrite chat evidence.
--
-- What the app legitimately does (verified against src/):
--   * receiver: status flips only (sent -> delivered -> read) — chats
--     page, messages page, AppShell delivery detector.
--   * sender: content edit (+ is_edited) and delete (is_deleted = true,
--     content = '', media_url = null) — chats page.
--   * nothing else: identity, linkage, type and reply columns are set
--     once at INSERT and never change.
--
-- This trigger enforces that split column by column. It works WITH the
-- existing messages_edit_window trigger in rls-policies.sql (which keeps
-- enforcing the 30-minute window on the sender's own edits/deletes);
-- either trigger raising blocks the update. The window trigger guards
-- content / is_deleted / media_url after 30 minutes (audit M-11: a
-- sender could otherwise swap the photo at any time); this trigger
-- guards WHO may touch each column at any age — the sender alone may
-- change content / media_url, the receiver alone may flip status.
--
-- Service role (edge functions) and direct database sessions (no JWT at
-- all) bypass the trigger, mirroring prevent_privilege_escalation in
-- rls-policies.sql.
--
-- RUN: paste into the Supabase SQL editor and run as postgres. Idempotent
-- — safe to re-run (CREATE OR REPLACE + DROP TRIGGER IF EXISTS).
-- PRECONDITION: none on the data. Verify after running: as the receiver,
-- a status flip to 'read' must still work and a content change must
-- fail; as the sender, an edit within 30 minutes must still work.
create or replace function public.prevent_message_column_abuse()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Service-role calls (edge functions) and direct database access (no
  -- JWT: the admin working in the SQL editor) are allowed through.
  if (auth.jwt() ->> 'role') = 'service_role' or auth.jwt() is null then
    return new;
  end if;

  -- Identity, linkage, type and reply columns are immutable once the
  -- message exists. So are the row's own id and updated_at (audit C-L2):
  -- rewriting id orphans replies / reactions that point at the message,
  -- rewriting updated_at reorders chat evidence. updated_at is checked
  -- through to_jsonb because the column is not evidenced in the repo —
  -- if it does not exist, the check is a no-op instead of breaking
  -- every update; if it does exist, changing it raises.
  if old.id is distinct from new.id
     or (to_jsonb(old) -> 'updated_at') is distinct from (to_jsonb(new) -> 'updated_at')
     or old.sender_id is distinct from new.sender_id
     or old.receiver_id is distinct from new.receiver_id
     or old.transaction_ref is distinct from new.transaction_ref
     or old.admin_thread_id is distinct from new.admin_thread_id
     or old.created_at is distinct from new.created_at
     or old.message_type is distinct from new.message_type
     or old.reply_to_id is distinct from new.reply_to_id
     or old.reply_to_type is distinct from new.reply_to_type
     or old.reply_to_content is distinct from new.reply_to_content
     or old.reply_to_sender_label is distinct from new.reply_to_sender_label
     or old.reply_to_media_url is distinct from new.reply_to_media_url then
    raise exception 'messages: id, timestamps, sender, receiver, conversation, type and reply columns cannot be changed';
  end if;

  -- Content edits and deletes are the sender's only. (The 30-minute
  -- window itself is enforced by the existing messages_edit_window
  -- trigger.)
  if (old.content is distinct from new.content
      or old.is_edited is distinct from new.is_edited
      or old.is_deleted is distinct from new.is_deleted
      or old.media_url is distinct from new.media_url)
     and auth.uid() is distinct from old.sender_id then
    raise exception 'messages: only the sender can edit or delete a message';
  end if;

  -- Status flips (sent -> delivered -> read) are the receiver's only.
  if old.status is distinct from new.status
     and auth.uid() is distinct from old.receiver_id then
    raise exception 'messages: only the receiver can change a message status';
  end if;

  return new;
end;
$$;

drop trigger if exists messages_column_lock on public.messages;
create trigger messages_column_lock
  before update on public.messages
  for each row execute function public.prevent_message_column_abuse();

-- Status values (audit C-L2): only these three are ever written — the
-- app inserts 'sent' and flips to 'delivered' / 'read' (chats page,
-- messages page, AppShell delivery detector). 'sending' / 'failed' are
-- local optimistic states in the chats page and are never written to
-- the database. Added only if the constraint does not exist yet, so the
-- file stays re-runnable. NOTE: if live rows already carry another
-- status, this ALTER FAILS — find them first:
--   select status, count(*) from public.messages group by status;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_status_check'
      and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_status_check
      check (status in ('sent', 'delivered', 'read'));
  end if;
end $$;
