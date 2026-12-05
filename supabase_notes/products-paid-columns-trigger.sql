-- supabase_notes/products-paid-columns-trigger.sql
--
-- ChatGPT weekly security review, High 2: sellers can set paid and fee
-- fields on their own listings. The products RLS policies restrict which
-- rows and statuses a seller can write, but no column restriction exists,
-- so a seller could INSERT or UPDATE sponsored_until (free permanent
-- sponsorship, bypassing the ₦1,000 sponsor feature) or university_id
-- (process-escrow takes the platform fee % from it, so pointing a
-- listing at a 0%-fee institution dodges platform revenue).
--
-- What this does (BEFORE INSERT OR UPDATE trigger on public.products):
--   * sponsored_until: never writable by a client. INSERT forces it to
--     NULL; UPDATE raises on any change. Only sponsor-listing and the
--     fee-reconcile functions (service role) may set it, after payment.
--   * university_id: INSERT forces it to the seller's own institution
--     (upper-cased — products store it upper-cased, users store it
--     lowercase, see src/lib/institutionSettings.ts); UPDATE raises on
--     any change. If the seller has NO university on file, the INSERT is
--     rejected outright (audit M-12, fail closed) instead of keeping the
--     supplied value — a NULL-university seller could otherwise point a
--     listing at a 0%-fee institution.
--   * base_price / last_price / buyer_price / slashed_price: DELIBERATELY
--     NOT blocked. The seller sets their own price at creation and the
--     edit form rewrites all four on every save
--     (src/features/seller/actions.ts productPayload), so a blanket block
--     would break listing creation and every listing edit. The
--     price-tampering risk at checkout (bait-and-switch: raise the price
--     after the buyer opened the page) is fixed in the checkout functions
--     by requiring the expected price — that is the layer that can tell a
--     legitimate edit from a mid-checkout change, and a trigger cannot.
--   * status / seller_id stay policy-controlled (rls-policies.sql); this
--     trigger does not touch them.
--
-- Service role (edge functions) and direct database sessions (no JWT at
-- all, e.g. the admin in the SQL editor) bypass the trigger, mirroring
-- prevent_privilege_escalation in rls-policies.sql.
--
-- RUN: paste into the Supabase SQL editor and run as postgres. Idempotent
-- — safe to re-run (CREATE OR REPLACE + DROP TRIGGER IF EXISTS).
-- PRECONDITION: none on the data (the trigger only constrains future
-- writes). Verify after running: as a test seller, an update setting
-- sponsored_until must fail, an update changing university_id must fail,
-- and a normal edit (title / price) must still succeed.
create or replace function public.prevent_products_paid_column_abuse()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uni text;
begin
  -- Service-role calls (edge functions) and direct database access (no
  -- JWT: the admin working in the SQL editor) are allowed through.
  if (auth.jwt() ->> 'role') = 'service_role' or auth.jwt() is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- A seller-supplied sponsorship is never legitimate: only the paid
    -- sponsor flow (service role) may set it.
    new.sponsored_until := null;
    -- The listing belongs to the seller's own institution, always.
    -- FAIL CLOSED (audit M-12 / B-L4): if the seller has no university
    -- on file, the insert is rejected instead of leaving the supplied
    -- university_id alone — the old behaviour let a seller with a NULL
    -- university_id point a listing at a 0%-fee or promo-active
    -- institution and dodge platform fees. A seller with no university
    -- must complete their profile (university_id is required at
    -- signup / complete-profile) before listing.
    select upper(u.university_id) into v_uni
      from public.users u where u.id = new.seller_id;
    if v_uni is null then
      raise exception 'products: seller has no university on file — complete your profile before listing';
    end if;
    new.university_id := v_uni;
    return new;
  end if;

  -- UPDATE: the two money columns can never move from the client.
  if old.sponsored_until is distinct from new.sponsored_until then
    raise exception 'products: sponsored_until can only be changed by the service role (paid sponsorship)';
  end if;
  if old.university_id is distinct from new.university_id then
    raise exception 'products: university_id can only be changed by the service role';
  end if;
  return new;
end;
$$;

drop trigger if exists products_paid_columns on public.products;
create trigger products_paid_columns
  before insert or update on public.products
  for each row execute function public.prevent_products_paid_column_abuse();
