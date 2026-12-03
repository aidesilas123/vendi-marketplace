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
