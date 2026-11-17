-- Feed ranking, paging, and promoted distribution — server-side.
-- Replaces the client-side rankProductsByScore + boostAdminListings for the
-- non-search feed. Ranking, paging, and search all use the same order.
--
-- NEW MARKETPLACE RANKING (Option 2 + quota, 2026-11-09 / 2026-11-14):
-- The app is new, so a harsh engagement-based ranking would make new users
-- invisible (they have no opens, saves, or ratings yet). Everyone is
-- prioritized roughly equally, with only a very small boost for ratings
-- and verification. Engagement is NOT counted in the score yet —
-- it comes back later once there is real engagement data to rank on.
--
-- Tiers (regular items only): unseen first, seen after. The feed is two
-- blocks — everything the viewer has NOT seen (an impression/open in
-- product_views), then everything they have. Seen depends on impressions
-- being recorded: BuyerProductCard records a scroll-pass impression
-- (src/lib/impressions.ts, kind='impression'; the kind column was run
-- live 2026-11-11) — if those stop arriving, seen items stay in the
-- unseen block and only the shuffle moves them.
--
-- Light score (regular items only — freshness is the main order):
--   freshness = max(0, 50 - ageDays)              (new starts +50, fades ~50d)
--   verified seller = +3
--   seller average_rating >= 4.0 = +3
--   engagement (opens/saves/questions) = 0 for now, new marketplace.
--   per-refresh shuffle = a deterministic 0-10 seeded by (product, viewer,
--   p_seed), so the order varies on each refresh but is stable while paging.
--   0-10 was picked by simulation (2026-11-14): it more than doubles top-10
--   churn vs the old 0-3, while a same-boosts week-old listing still
--   essentially never outranks today's (freshness stays the main signal).
--   Freshness was softened 50-2/day -> 50-1/day (2026-11-14): a new
--   marketplace should not bury a week-old listing from a small seller.
--
-- Seller round-robin (2026-11-10): freshness scores by day, so a seller's
-- posts made at the same time tie and would sit adjacently. Inside each
-- tier block, each seller's best item comes first, then everyone's
-- second-best, and so on — no two adjacent items share a seller.
--
-- Own listings excluded (2026-11-10): the viewer never sees their own
-- listings in the feed — the feed is for finding other people's stuff, and
-- sellers manage theirs from the seller dashboard and their profile. This
-- applies to every block, promoted included. Search still finds your own
-- listings (search is a lookup, not discovery).
--
-- PROMOTED QUOTA (2026-11-14, supersedes the sponsored slots + even admin
-- merge): sponsored and admin posts are NOT scored and NOT pinned. Each
-- 30-row page carries a fixed 4 promoted — 2 sponsored + 2 admin — taken
-- from a seeded random order (hash of product + p_seed), sliced per page,
-- so a page never repeats a promoted post within one refresh and a new
-- refresh picks a different set. If one pool is short for a page, the
-- other pool fills it; if both pools together are short, regular listings
-- fill the page to 30. The 4 sit evenly spread through the page (about
-- positions 4, 12, 19, 27 of 30), never first or last, sponsored and admin
-- alternating. The quota pool is ALL sponsored/admin posts, seen or not —
-- a seen promoted post stays eligible, otherwise seen promoted posts would
-- pile at the bottom. If regulars run out before the promoted pools do,
-- a page carries more than 4 promoted rather than going short: a page is
-- only short when it is genuinely the last one. Page composition is a
-- small recurrence (page_stats): promoted first (4, plus overflow when
-- regulars are scarce), regulars fill the rest — so a short page can
-- never strand items on a later page the app never fetches.
--
-- p_seed: the client passes a fresh random seed on each explicit refresh
-- (pull-to-refresh). All pages of that refresh use the same seed, so paging
-- stays consistent; a new refresh gets a new seed, so the order changes.
-- Default 0 keeps old callers working (fixed shuffle).
--
-- Returns product ids in final display order for one page. The app fetches
-- the full rows by id (same pattern as search_products) and keeps RPC order.
-- Drop the stale pre-p_seed overload (9 params, no p_seed). CREATE OR
-- REPLACE only replaces the same signature, so the old version survived
-- alongside the new 10-param one. The app calls the 10-param version
-- (it passes p_seed); old callers omitting p_seed should resolve to the
-- new overload because p_seed has a default (0) — stated as reasoning,
-- not verified. If the RPC ever errors, the app falls back to plain
-- date order, so dropping this cannot break the feed outright.
drop function if exists public.feed_products(uuid, text, text, text, integer, integer, numeric, numeric, boolean);

create or replace function public.feed_products(
  p_viewer_id uuid default null,
  p_campus text default null,
  p_university text default null,
  p_category text default 'All',
  p_limit int default 30,
  p_offset int default 0,
  p_min_price numeric default null,
  p_max_price numeric default null,
  p_delivery_only boolean default false,
  p_seed int default 0
)
returns table (product_id uuid, score float, trending boolean)
language sql
stable
security definer
set search_path = public
as $$
  with recursive params as (
    -- M1 (audit 2026-11-10): the viewer, campus and university are derived
    -- server-side from auth.uid() + the users row. The caller-supplied
    -- p_viewer_id / p_campus / p_university are kept for signature
    -- compatibility but are NOT trusted: they are used only as a fallback
    -- when the caller is anonymous (auth.uid() IS NULL) or the viewer's
    -- users row has no campus / university set. p_limit is clamped to 50.
    -- SCOPING (2026-11-17): per INSTITUTION only. The campus filter was
    -- removed — students at the same institution see each other's listings
    -- regardless of campus (a Kongo student sees Samaru listings). The
    -- campus value is still derived here but no longer filters anything.
    select
      coalesce(auth.uid(), p_viewer_id) as viewer_id,
      coalesce(
        (select nullif(upper(btrim(u.campus)), '') from public.users u where u.id = auth.uid()),
        p_campus
      ) as campus,
      coalesce(
        (select nullif(upper(btrim(u.university_id)), '') from public.users u where u.id = auth.uid()),
        p_university
      ) as university,
      least(greatest(coalesce(p_limit, 30), 1), 50) as lim,
      greatest(coalesce(p_offset, 0), 0) as off,
      -- coalesce guards a NULL seed from old callers; the app always passes one.
      coalesce(p_seed, 0) as seed
  ),
  eng as (
    select
      p.id as pid,
      count(*) filter (where pv.kind = 'open') as opens,
      count(*) filter (where pv.kind = 'impression') as impressions
    from public.products p
    cross join params prm
    left join public.product_views pv on pv.product_id = p.id
    where (p.status = 'ACTIVE' or (p.status = 'SOLD' and p.updated_at > now() - interval '24 hours'))
      and (prm.university is null or p.university_id = prm.university)
      and (p_category = 'All' or p.category = p_category)
      and (p_min_price is null or p.base_price >= p_min_price)
      and (p_max_price is null or p.base_price <= p_max_price)
      and (not p_delivery_only or p.delivery_available = true)
    group by p.id
  ),
  saves as (
    select product_id, count(*) as n
    from public.saved_items
    group by product_id
  ),
  questions as (
    select product_id, count(*) as n
    from public.product_reviews
    where parent_id is null
    group by product_id
  ),
  seen as (
    select pv.product_id
    from public.product_views pv
    cross join params prm
    where prm.viewer_id is not null and pv.viewer_id = prm.viewer_id
    group by pv.product_id
  ),
  scored as (
    select
      p.id as pid,
      p.seller_id as seller_id,
      coalesce(u.is_admin, false) as is_admin,
      (p.sponsored_until is not null and p.sponsored_until > now()) as is_sponsored,
      (sn.product_id is not null) as is_seen,
      -- Score applies to REGULAR items only. Promoted items are a quota,
      -- not ranked, so they carry score 0 (the app ignores the returned
      -- score; it keeps RPC order). Output aliases cannot be referenced
      -- in the same SELECT list, so the is_admin / is_sponsored tests
      -- are repeated here.
      case when coalesce(u.is_admin, false)
        or (p.sponsored_until is not null and p.sponsored_until > now())
      then 0 else (
        greatest(0, 50 - floor(extract(epoch from (now() - p.created_at)) / 86400))
        + (case when coalesce(u.is_verified, false) then 3 else 0 end)
        + (case when coalesce(u.average_rating, 0) >= 4 then 3 else 0 end)
        + (abs(hashtext(p.id::text || coalesce(prm.viewer_id::text, '') || prm.seed::text)) % 1000) / 1000.0 * 10
      ) end as score,
      -- Trending still reads real engagement (opens/saves/questions), even
      -- though engagement no longer feeds the ranking score.
      (coalesce(e.opens, 0) * 10 + coalesce(s.n, 0) * 15 + coalesce(q.n, 0) * 5 >= 30) as trending,
      -- Seeded order for the promoted pools. No viewer in the hash: the
      -- seed is already fresh per viewer per refresh.
      abs(hashtext(p.id::text || prm.seed::text)) as promo_ord
    from public.products p
    cross join params prm
    join public.users u on u.id = p.seller_id
    left join eng e on e.pid = p.id
    left join saves s on s.product_id = p.id
    left join questions q on q.product_id = p.id
    left join seen sn on sn.product_id = p.id
    where (p.status = 'ACTIVE' or (p.status = 'SOLD' and p.updated_at > now() - interval '24 hours'))
      and (prm.university is null or p.university_id = prm.university)
      and (p_category = 'All' or p.category = p_category)
      and (p_min_price is null or p.base_price >= p_min_price)
      and (p_max_price is null or p.base_price <= p_max_price)
      and (not p_delivery_only or p.delivery_available = true)
      and (prm.viewer_id is null or p.seller_id <> prm.viewer_id)
  ),
  unseen_regular as (
    -- Seller round-robin (see header): each seller's best first, then
    -- everyone's second-best, so same-seller posts never pack together.
    select pid, score, trending,
      row_number() over (order by seller_seq, score desc, pid) as r
    from (
      select pid, score, trending, seller_id,
        row_number() over (partition by seller_id order by score desc, pid) as seller_seq
      from scored where not is_admin and not is_sponsored and not is_seen
    ) rr
  ),
  seen_ranked as (
    -- Same seller round-robin as unseen_regular, for the seen block.
    select pid, score, trending,
      row_number() over (order by seller_seq, score desc, pid) as r2
    from (
      select pid, score, trending, seller_id,
        row_number() over (partition by seller_id order by score desc, pid) as seller_seq
      from scored where not is_admin and not is_sponsored and is_seen
    ) rr
  ),
  regulars as (
    -- One regular stream, 0-based rank: unseen first (round-robin), then
    -- seen (round-robin). Promoted items are NOT in this stream.
    select pid, score, trending, (r - 1) as grank
    from unseen_regular
    union all
    select pid, score, trending,
      (select count(*) from unseen_regular) + (r2 - 1) as grank
    from seen_ranked
  ),
  spon_pool as (
    -- Sponsored, not admin. Admin takes precedence: an admin listing that
    -- is also sponsored lives in the admin pool, not here.
    select pid, trending,
      row_number() over (order by promo_ord, pid) - 1 as m
    from scored where is_sponsored and not is_admin
  ),
  admin_pool as (
    select pid, trending,
      row_number() over (order by promo_ord, pid) - 1 as a
    from scored where is_admin
  ),
  counts as (
    select
      (select count(*) from regulars)::int as r_cnt,
      (select count(*) from spon_pool)::int as s_cnt,
      (select count(*) from admin_pool)::int as a_cnt
  ),
  dims as (
    select prm.lim, prm.off, prm.seed,
      c.r_cnt as r_cnt,
      c.s_cnt as s_cnt,
      c.a_cnt as a_cnt,
      c.s_cnt + c.a_cnt as p_cnt
    from params prm cross join counts c
  ),
  promoted as (
    -- One combined promoted sequence (slot k, 0-based). Slots alternate
    -- sponsored / admin (even k sponsored, odd k admin); when a pool is
    -- exhausted the other pool fills its slots, so slots are dense: the
    -- first S+A slots are all filled, none after. Mapping (verified by
    -- simulation): sponsored rank m -> k = 2m if m <= A else m + A;
    -- admin rank a -> k = 2a+1 if a < S else a + S.
    select pid, trending,
      case when m <= (select a_cnt from counts) then 2 * m else m + (select a_cnt from counts) end as k
    from spon_pool
    union all
    select pid, trending,
      case when a < (select s_cnt from counts) then 2 * a + 1 else a + (select s_cnt from counts) end as k
    from admin_pool
  ),
  page_stats as (
    -- Page composition, one row per page start state (pb = promoted
    -- consumed before this page, rb = regulars consumed before it).
    -- Each page takes promoted first — 4, plus overflow when regulars
    -- are scarce — then regulars fill the rest, so a page is only short
    -- when it is genuinely the last one. The recurrence stops once all
    -- items are consumed; the terminal row (t = rt = 0) matches nothing.
    select 0 as pg, 0 as pb, 0 as rb, d.lim, d.r_cnt, d.p_cnt
    from dims d
    union all
    select pg + 1,
      pb + least(p_cnt - pb, greatest(4, lim - (r_cnt - rb))),
      rb + least(r_cnt - rb, lim - least(p_cnt - pb, greatest(4, lim - (r_cnt - rb)))),
      lim, r_cnt, p_cnt
    from page_stats
    where pb + rb < r_cnt + p_cnt
  ),
  pages as (
    select pg, pb, rb,
      least(p_cnt - pb, greatest(4, lim - (r_cnt - rb))) as t,
      least(r_cnt - rb, lim - least(p_cnt - pb, greatest(4, lim - (r_cnt - rb)))) as rt,
      lim, r_cnt, p_cnt
    from page_stats
  ),
  promoted_placed as (
    -- Promoted item k belongs to the page whose [pb, pb + t) slice holds
    -- it. In-page spread uses the page's ACTUAL length (t + rt), not lim,
    -- so a short last page still spreads its promoted evenly instead of
    -- piling them at the end: promoted i gets (i + 0.5) * (t + rt) / t.
    select pr.pid, 0::float as score, pr.trending, pg.pg,
      (pr.k - pg.pb + 0.5) * (pg.t + pg.rt) / nullif(pg.t, 0) as ord_key
    from promoted pr
    join pages pg on pr.k >= pg.pb and pr.k < pg.pb + pg.t
  ),
  regular_placed as (
    -- Regular of stream rank grank belongs to the page whose
    -- [rb, rb + rt) slice holds it; spread key mirrors the promoted one.
    select rg.pid, rg.score::float as score, rg.trending, pg.pg,
      (rg.grank - pg.rb + 0.5) * (pg.t + pg.rt) / nullif(pg.rt, 0) as ord_key
    from regulars rg
    join pages pg on rg.grank >= pg.rb and rg.grank < pg.rb + pg.rt
  ),
  merged as (
    select pid, score, trending, pg, ord_key, true as is_promoted
    from promoted_placed
    union all
    select pid, score, trending, pg, ord_key, false as is_promoted
    from regular_placed
  ),
  placed as (
    -- Final in-page position: order by the continuous key (ties go to the
    -- regular item, then pid for determinism). Global sequence is page
    -- number * lim + position, so the final limit/offset paginates the
    -- assembled feed exactly like the app's page fetches.
    select pid, score, trending, pg,
      row_number() over (
        partition by pg order by ord_key asc nulls last, is_promoted asc, pid
      ) as pos
    from merged
  )
  select pid as product_id, score, trending
  from placed
  order by pg, pos
  limit (select lim from params) offset (select off from params);
$$;
