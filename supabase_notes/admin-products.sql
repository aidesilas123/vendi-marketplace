-- supabase_notes/admin-products.sql
--
-- Admin read access to products. The admin dashboard needs to read any
-- product — including a SOLD listing older than 24h — to show the
-- disputed product inside a case. The public policy only covers ACTIVE /
-- APPROVED / SOLD < 24h / own, so an admin reading an old SOLD product
-- gets nothing back. This policy is additive (OR with the public one);
-- it changes nothing for buyers or sellers.
--
-- Run once in the Supabase SQL editor.

drop policy if exists "products_select_admin" on public.products;
create policy "products_select_admin" on public.products
  for select using (
    exists (
      select 1 from public.users
      where id = auth.uid() and is_admin
    )
  );
