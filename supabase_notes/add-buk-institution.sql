-- supabase_notes/add-buk-institution.sql
--
-- Activate BUK (Bayero University Kano) for launch.
--
-- What this does: upserts the institution_settings row for 'buk',
-- copying the live global fee % / promo flag from platform_settings
-- id = 1, with is_active = true. It uses DO UPDATE (not DO NOTHING)
-- because the seed in institution-settings.sql already created a
-- 'buk' row with is_active = false — this file flips it on while
-- leaving its fee values untouched.
--
-- NOT in this file: the public.institutions row for BUK. The
-- institutions table definition is NOT in the repo (there is no
-- supabase_notes/institutions.sql and no create-table for it in any
-- SQL file — only useInstitutions.ts selecting id, name, short_name,
-- campuses, is_active), so its columns cannot be verified here. If a
-- 'buk' row does not exist in public.institutions yet, add it in the
-- SQL editor or the admin dashboard (id 'buk', name 'Bayero
-- University Kano', short_name 'buk', campuses New Campus (Main) /
-- Old Campus / Aminu Kano Teaching Hospital (AKTH), is_active true)
-- before launch, or the app will not offer BUK in the pickers.
-- The offline fallback list (src/constants/universities.ts, buk
-- isActive: true) already matches this activation.
--
-- RUN: paste into the Supabase SQL editor and run as postgres.
-- Idempotent - safe to re-run (upsert on university_id).
-- PRECONDITION: platform_settings id = 1 exists (the live global
-- row). Verify after running:
--   select * from public.institution_settings where university_id = 'buk';
--   -- Expect one row, is_active = true, fee % / promo copied from global.
insert into public.institution_settings (university_id, platform_fee_percentage, is_launch_promo_active, is_active)
select 'buk', platform_fee_percentage, is_launch_promo_active, true
from public.platform_settings
where id = 1
on conflict (university_id) do update set is_active = true;
