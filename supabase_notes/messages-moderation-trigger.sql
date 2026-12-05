-- supabase_notes/messages-moderation-trigger.sql
--
-- Audit H-12 (minimal enforcement): the nexus-gatekeeper only RETURNS a
-- message-moderation decision and nothing in the repo acted on it — chat
-- messages are inserted straight from the chats page
-- (src/app/chats/page.tsx) with no moderation call at all, so phone
-- numbers, WhatsApp links and off-platform meetup plans went straight
-- into chat and let a deal leave escrow.
--
-- This is the server-side backstop: a BEFORE INSERT OR UPDATE trigger
-- on public.messages that rejects a row whose TEXT matches a deny-list
-- of clear off-platform contact patterns. It does NOT call the AI
-- (harassment / threat judgement stays with the gatekeeper, which the
-- product Q&A review flow already enforces); it blocks only patterns
-- that are unambiguous contact details or links.
--
-- What is blocked (content only — see below for what is NOT scanned):
--   * Nigerian phone numbers, with or without spaces / dashes / dots /
--     brackets: 08031234567, 0803 123 4567, +234 803 123 4567,
--     2348031234567, 8031234567. The digits are flattened (separators
--     stripped) before matching, so spacing tricks do not help.
--   * Off-platform link domains: wa.me, api.whatsapp.com,
--     chat.whatsapp.com, t.me, telegram.me, instagram.com, twitter.com.
--   * Any bare URL: http(s)://..., www...., or a bare domain
--     (vendi.com.ng, myshop.com, bit.ly/abc).
--   * Social handles: @username (letter first, 4+ chars) and the
--     "my ig: username" / "telegram: @x" phrasing.
--
-- What is deliberately NOT blocked (checked mentally against ordinary
-- chat before writing the patterns):
--   * Prices: "150000", "₦1,500,000", "50000 negotiable" — digit runs
--     stay short and comma-separated, and the phone pattern needs an
--     11-digit 0[789][01] run (or 13-digit 234 run, or 10-digit
--     [789][01] run) with non-digit boundaries.
--   * "call me" / "call me when you are at the gate" — no digits, no
--     link, no handle.
--   * Addresses: "No 12, Samaru, Zaria" — short digit runs only.
--   * "I don't have whatsapp" — the word alone is not blocked; only
--     wa.me / whatsapp.com links and the "whatsapp: <handle>" form are.
--   * "meet @ 5pm" — @ followed by a space is not a handle.
--   * Emails: "a@b.com" — the @ is preceded by a word character, so
--     the handle pattern skips it, and the bare-domain pattern refuses
--     a domain preceded by @.
--   * "Photo" / "Video message" / "Voice note" — the fixed content the
--     chats page writes for caption-less media.
--
-- What is NOT scanned, and why:
--   * media_url is NEVER scanned: every media message carries a
--     Cloudinary https URL there, which would trip the URL pattern on
--     every photo. Captions live in content and ARE scanned.
--   * reply_to_content is not scanned: it only ever quotes a message
--     that already passed this trigger.
--   * Admin support threads (admin_thread_id is not null) are exempt:
--     those are platform-to-user messages, not deal chats, and an
--     admin may legitimately paste a help link. Service-role inserts
--     (edge functions such as admin-nudge-dispute) and direct database
--     sessions bypass too, mirroring messages-column-lock.sql.
--
-- UPDATE is covered as well as INSERT, so a clean message cannot be
-- edited into a phone number inside the 30-minute edit window. A
-- delete (content cleared to '') never matches, and a content edit
-- that does not change the text is skipped outright. This works WITH
-- the existing messages_edit_window and messages_column_lock triggers;
-- any of them raising blocks the write.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- Idempotent — safe to re-run (CREATE OR REPLACE + DROP TRIGGER IF
-- EXISTS). No data migration: existing messages are untouched.
-- PRECONDITION: none. Verify after running (as a signed-in test user
-- in a real deal thread): a message with a phone number must fail to
-- insert, and "Price is 50000, call me when you are at the gate"
-- must still send.

create or replace function public.reject_off_platform_contact()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_text text := coalesce(new.content, '');
  -- Separators stripped so "0803 123 4567" and "+234-803-123-4567"
  -- collapse to the digit run they are. Letters and commas are kept,
  -- so digits from different words can never join into a fake number
  -- ("Price 150000, flat 12" stays two short runs, not one long one).
  v_flat text := regexp_replace(v_text, '[\s\-().]', '', 'g');
begin
  -- Service-role calls (edge functions) and direct database access (no
  -- JWT: the admin working in the SQL editor) are allowed through,
  -- mirroring prevent_message_column_abuse in messages-column-lock.sql.
  if (auth.jwt() ->> 'role') = 'service_role' or auth.jwt() is null then
    return new;
  end if;

  -- Admin support threads are platform-to-user, not deal chats.
  if new.admin_thread_id is not null then
    return new;
  end if;

  -- On update, only a real content change is moderated at all.
  if tg_op = 'UPDATE' and new.content is not distinct from old.content then
    return new;
  end if;

  -- 1. Nigerian phone numbers (flattened): 11 digits starting 0[789][01]
  --    (0803, 0810, 0705, 0906, 0913, ...), 13 digits starting 234, or
  --    10 digits starting [789][01] (number written without the leading
  --    0). Non-digit boundaries stop a longer digit run matching inside
  --    itself. Prices and addresses never reach these lengths.
  if v_flat ~ '(^|[^0-9])(0[789][01][0-9]{8}|234[789][01][0-9]{8}|[789][01][0-9]{8})([^0-9]|$)' then
    raise exception 'This message looks like it shares a phone number. Keep contact details in Vendi so your payment stays protected by escrow.';
  end if;

  -- 2. Off-platform link domains: WhatsApp, Telegram, Instagram, X.
  if v_text ~* 'wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com|t\.me|telegram\.me|instagram\.com|twitter\.com' then
    raise exception 'This message looks like it shares a link outside Vendi. Keep the chat here so your payment stays protected by escrow.';
  end if;

  -- 3. Bare URLs: a scheme, www., or a bare domain. The character
  --    before the domain must not be a word character, dot, dash or @,
  --    so "a@b.com" (an email) and "gmail.com" inside one are not
  --    treated as a bare link, while "check myshop.com" is.
  if v_text ~* '(https?://|www\.)\S'
     or v_text ~* '(^|[^a-z0-9@._-])([a-z0-9-]+\.)+(com|net|org|io|me|co|ng|app|link|ly|xyz|online|site|shop|dev|info|biz|tv|cc)\b' then
    raise exception 'This message looks like it shares a link outside Vendi. Keep the chat here so your payment stays protected by escrow.';
  end if;

  -- 4. Social handles: @username (letter first, 4+ characters — so
  --    "meet @ 5pm" and "@2go" pass), and the "my ig: username" /
  --    "telegram: @x" phrasing. The @ must not follow a word character,
  --    so an email address never matches as a handle.
  if v_text ~* '(^|[^a-z0-9._-])@[a-z][a-z0-9_.]{3,}'
     or v_text ~* '(^|[^a-z])(ig|instagram|telegram|whatsapp|tg)\s*[:\-]\s*\S' then
    raise exception 'This message looks like it shares a social media handle. Keep the chat here so your payment stays protected by escrow.';
  end if;

  return new;
end;
$$;

drop trigger if exists messages_moderation_deny_list on public.messages;
create trigger messages_moderation_deny_list
  before insert or update on public.messages
  for each row execute function public.reject_off_platform_contact();

-- Verification (run by hand in the SQL editor as a signed-in test user
-- in a real deal thread — NOT as postgres, which bypasses the trigger;
-- replace the ids with a real transaction_ref and two party user ids):
--
-- Must FAIL (trigger raises):
--   insert into public.messages (sender_id, receiver_id, transaction_ref, admin_thread_id, content, message_type, status)
--   values ('<sender>', '<receiver>', '<tx_ref>', null, 'My number is 0803 123 4567, call me', 'text', 'sent');
--   insert into public.messages (sender_id, receiver_id, transaction_ref, admin_thread_id, content, message_type, status)
--   values ('<sender>', '<receiver>', '<tx_ref>', null, 'Chat me on wa.me/2348031234567', 'text', 'sent');
--   insert into public.messages (sender_id, receiver_id, transaction_ref, admin_thread_id, content, message_type, status)
--   values ('<sender>', '<receiver>', '<tx_ref>', null, 'My IG is @john_doe, dm me there', 'text', 'sent');
--   insert into public.messages (sender_id, receiver_id, transaction_ref, admin_thread_id, content, message_type, status)
--   values ('<sender>', '<receiver>', '<tx_ref>', null, 'See it here https://myshop.com/item', 'text', 'sent');
--
-- Must SUCCEED (ordinary chat):
--   insert into public.messages (sender_id, receiver_id, transaction_ref, admin_thread_id, content, message_type, status)
--   values ('<sender>', '<receiver>', '<tx_ref>', null, 'Price is 50000, call me when you are at the gate. I stay at No 12, Samaru.', 'text', 'sent');
--   insert into public.messages (sender_id, receiver_id, transaction_ref, admin_thread_id, content, message_type, status)
--   values ('<sender>', '<receiver>', '<tx_ref>', null, 'I don''t have whatsapp, meet @ 5pm?', 'text', 'sent');
