-- supabase_notes/03-leftover-policy-cleanup.sql
--
-- Security fix pack 2026-12-11, step 3 of 5. Run after step 2.
--
-- Problem: the repo RLS policies are strict, but older broad permissive
-- policies still exist in the live database. Postgres combines permissive
-- policies with OR, so one leftover broad policy defeats the strict repo
-- policy on the same table and command.
--
-- Proved live, all rolled back:
--   * "Sellers update own listings" on products let a seller change their
--     own listing from ACTIVE to APPROVED, bypassing moderation. The repo
--     products_update_seller WITH CHECK only allows PENDING_REVIEW, DRAFT
--     or SOLD as the new status.
--   * "Sellers can view their own analytics" on product_views has a true
--     condition and exposed view events across users. The repo
--     product_views_select_own only allows viewer_id = auth.uid().
--   * An anonymous product_views insert policy with WITH CHECK (true)
--     overrides the repo insert rule that viewer_id must be the caller or
--     NULL for a logged-out viewer.
--
-- What this file does:
--   1. Drops the two named leftover policies if they exist.
--   2. Drops any other permissive policy on products or product_views, for
--      anon, authenticated or public, whose USING or WITH CHECK expression
--      is literally true. This catches the unnamed true insert policy
--      without guessing its name. It does not drop non-true policies by
--      pattern, because a broad but non-true policy could be an intended
--      admin policy; the diagnostic at the bottom lists every live policy
--      on the sensitive tables for review instead.
--   3. Recreates the intended strict products update policy and the two
--      intended product_views policies exactly as defined in
--      supabase_notes/rls-policies.sql, so the strict rules exist even if
--      live drift removed or changed them.
--
-- It deliberately does not touch products SELECT policies, including
-- products_select_public_or_own and products_select_admin, and it does not
-- drop policies on users, wallets or transactions. Those are listed by the
-- diagnostic for review, not changed blind.
--
-- Idempotent. Run in the Supabase SQL editor as postgres.

alter table public.products enable row level security;
alter table public.product_views enable row level security;

drop policy if exists "Sellers update own listings" on public.products;
drop policy if exists "Sellers can view their own analytics" on public.product_views;

do $$
declare
  p record;
begin
  for p in
    select schemaname, tablename, policyname, cmd, roles, qual, with_check
    from pg_policies
    where schemaname = 'public'
      and tablename in ('products', 'product_views')
      and permissive = 'PERMISSIVE'
      and cmd in ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'ALL')
      and roles && array['public', 'anon', 'authenticated']::name[]
      and policyname not in (
        'products_select_public_or_own',
        'products_select_admin',
        'products_insert_seller',
        'products_update_seller',
        'products_delete_seller',
        'product_views_insert_own_or_anon',
        'product_views_select_own'
      )
      and (
        lower(regexp_replace(coalesce(qual, ''), '[[:space:]()]', '', 'g')) = 'true'
        or lower(regexp_replace(coalesce(with_check, ''), '[[:space:]()]', '', 'g')) = 'true'
      )
  loop
    raise notice 'Dropping leftover true policy %.% on %.%',
      p.policyname, p.cmd, p.schemaname, p.tablename;
    execute format('drop policy if exists %I on %I.%I', p.policyname, p.schemaname, p.tablename);
  end loop;
end;
$$;

-- Intended strict products update rule. A seller may edit their own
-- editable listing, but the new status can only be PENDING_REVIEW, DRAFT
-- or SOLD. ACTIVE, APPROVED and REJECTED transitions stay server-side.
drop policy if exists "products_update_seller" on public.products;
create policy "products_update_seller" on public.products
  for update
  using (
    seller_id = auth.uid()
    and status in ('ACTIVE', 'APPROVED', 'PENDING_REVIEW', 'DRAFT')
  )
  with check (
    seller_id = auth.uid()
    and status in ('PENDING_REVIEW', 'DRAFT', 'SOLD')
  );

-- Intended product_views insert rule. Signed-in viewers record only their
-- own views. Logged-out viewers record NULL. Nobody can forge another
-- user's viewer_id.
drop policy if exists "product_views_insert_own_or_anon" on public.product_views;
drop policy if exists "product_views_insert_own" on public.product_views;
create policy "product_views_insert_own_or_anon" on public.product_views
  for insert with check (
    (viewer_id = auth.uid() or viewer_id is null)
    and exists (select 1 from public.products p where p.id = product_id)
  );

-- Intended product_views read rule. A client reads only its own view rows.
-- Seller totals come from product_engagement and feed_products, not from a
-- direct cross-user read of product_views.
drop policy if exists "product_views_select_own" on public.product_views;
create policy "product_views_select_own" on public.product_views
  for select using (viewer_id = auth.uid());

-- ======================================================================
-- Diagnostic and verification, read-only. Review every row.
--
-- Expected on products:
--   products_select_public_or_own SELECT, status based
--   products_select_admin SELECT, admin based, if admin-products.sql ran
--   products_insert_seller INSERT, own seller and DRAFT/PENDING_REVIEW
--   products_update_seller UPDATE, strict status rule above
--   products_delete_seller DELETE, own seller
--   No "Sellers update own listings". No true USING or WITH CHECK policy.
--
-- Expected on product_views:
--   product_views_insert_own_or_anon INSERT, caller-or-null viewer rule
--   product_views_select_own SELECT, viewer_id = auth.uid()
--   No "Sellers can view their own analytics". No true policy.
--
-- users, wallets and transactions are listed only for drift review. This
-- file does not change them. Any permissive true policy, or any client
-- INSERT/UPDATE/DELETE policy on wallets or transactions, needs a separate
-- reviewed fix before launch.
-- ======================================================================
select
  schemaname,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
from pg_policies
where schemaname = 'public'
  and tablename in ('products', 'product_views', 'users', 'wallets', 'transactions')
order by tablename, cmd, policyname;
