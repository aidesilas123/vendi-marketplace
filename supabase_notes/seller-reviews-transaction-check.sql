-- supabase_notes/seller-reviews-transaction-check.sql
--
-- ChatGPT weekly security review, Medium (fake seller reviews):
-- seller_reviews doesn't check that the buyer ever transacted with the
-- seller — anyone can review any seller.
--
-- What this does (BEFORE INSERT trigger on public.seller_reviews): the
-- reviewer must have a successful checkout payment to the seller. A
-- checkout row is a transactions row with user_id = buyer, seller_id =
-- seller, type = 'debit', status = 'successful' and a product_id.
-- Fee rows cannot match: they carry no seller_id and no product_id
-- (and carry metadata.kind verification/sponsorship). The existing RLS
-- policy (buyer_id = auth.uid(), buyer <> seller, seller exists) and
-- the one-review-per-pair unique index stay as they are.
--
-- "Paid" is the bar, not "released": a buyer who paid has transacted
-- even while the inspection window is still open. A refunded deal
-- usually leaves the checkout row non-successful, so a refunded buyer
-- cannot review — that is the intended side of the line.
--
-- But a review written DURING the window stands even if the deal is
-- then refunded (audit M-14): the cleanup trigger below flags reviews
-- from that buyer/seller pair for admin review when the deal's money
-- moves back. Flagged reviews are NOT auto-deleted — an admin decides
-- (retaliatory review of a returned item, or a glowing review of an
-- item that went back, both deserve a human look). Until the app
-- filters flagged rows from public display, treat flagged_for_review
-- as the admin queue: the profile / product pages should exclude rows
-- with flagged_for_review = true, and an admin clears the flag with
--   update public.seller_reviews set flagged_for_review = false
--   where id = '<review-id>';
-- (service role / SQL editor only — there is no client UPDATE policy
-- on seller_reviews, so the flag cannot be cleared from the app.)
--
-- Service role (edge functions) and direct database sessions (no JWT at
-- all) bypass the trigger, mirroring prevent_privilege_escalation in
-- rls-policies.sql.
--
-- RUN: paste into the Supabase SQL editor and run as postgres. Idempotent
-- — safe to re-run (CREATE OR REPLACE + DROP TRIGGER IF EXISTS).
-- PRECONDITION: none — the trigger only fires on INSERT, so existing
-- reviews are not re-checked. To see how many existing reviews have no
-- matching deal, run this first:
--   select count(*) from public.seller_reviews sr where not exists (
--     select 1 from public.transactions t
--     where t.user_id = sr.buyer_id and t.seller_id = sr.seller_id
--       and t.type = 'debit' and t.status = 'successful'
--       and t.product_id is not null);
create or replace function public.require_review_transaction()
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
  if not exists (
    select 1 from public.transactions t
    where t.user_id = new.buyer_id
      and t.seller_id = new.seller_id
      and t.type = 'debit'
      and t.status = 'successful'
      and t.product_id is not null
  ) then
    raise exception 'seller_reviews: you can only review a seller you have bought from';
  end if;
  return new;
end;
$$;

drop trigger if exists seller_reviews_require_transaction on public.seller_reviews;
create trigger seller_reviews_require_transaction
  before insert on public.seller_reviews
  for each row execute function public.require_review_transaction();

-- Rating range (audit H-19 gap): the review UI is 1–5 stars
-- (src/app/product/page.tsx: the star picker rejects 0 and submits
-- 1–5), so the database enforces the same range. Without this, a raw
-- insert could store rating 0, 6 or -100 and corrupt the seller's
-- average_rating. Added only if the constraint does not exist yet, so
-- the file stays re-runnable. NOTE: if live rows already carry a rating
-- outside 1–5, this ALTER FAILS — find them first:
--   select rating, count(*) from public.seller_reviews
--    where rating < 1 or rating > 5 group by rating;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'seller_reviews_rating_check'
      and conrelid = 'public.seller_reviews'::regclass
  ) then
    alter table public.seller_reviews
      add constraint seller_reviews_rating_check
      check (rating >= 1 and rating <= 5);
  end if;
end $$;

-- Cleanup (audit M-14): when a deal's money moves back, flag the
-- reviews from that buyer/seller pair for admin review.
--
-- Which row signals "refunded" depends on the path:
--   * online checkout: the checkout row is type 'debit'; it goes
--     'successful' -> 'failed' / 'cancelled' when the payment is
--     reversed.
--   * wallet checkout: the hold row is type 'escrow_hold'; it goes
--     'pending' / 'disputed' -> 'cancelled' in the cancel / resolve
--     refund RPCs (cancel-escrow-refund.sql, resolve-dispute-refund.sql).
-- Either transition flags every review by that buyer of that seller
-- (seller_reviews has no product_id, so the flag is per pair — the
-- admin sees the pair and decides). The flag is set, never cleared,
-- by this trigger: only an admin clears it (see the header).
--
-- FIX 2026-12-07: 'refunded' was removed from the first branch.
-- It is NOT a value of the transaction_status enum (valid values:
-- pending, successful, failed, cancelled, disputed, processing).
-- A string literal that is not a valid enum value makes Postgres
-- raise ERROR 22P02 inside this trigger on EVERY UPDATE to
-- public.transactions, which broke all checkout reconciles (the
-- claim UPDATE failed and was misreported as 409 "being processed
-- by another run"). Never add an enum value here unless it is first
-- added to the transaction_status enum.
alter table public.seller_reviews
  add column if not exists flagged_for_review boolean not null default false;

create or replace function public.flag_reviews_on_refund()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (old.type = 'debit' and old.status = 'successful'
        and new.status in ('failed', 'cancelled'))
     or (old.type = 'escrow_hold' and old.status in ('pending', 'disputed')
        and new.status = 'cancelled') then
    update public.seller_reviews
       set flagged_for_review = true
     where buyer_id = new.user_id
       and seller_id = new.seller_id;
  end if;
  return new;
end;
$$;

drop trigger if exists seller_reviews_flag_on_refund on public.transactions;
create trigger seller_reviews_flag_on_refund
  after update on public.transactions
  for each row execute function public.flag_reviews_on_refund();
