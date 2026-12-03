-- supabase_notes/add-pending-fee-unique-index.sql
--
-- One pending fee payment per user + kind (+ product). Stops the
-- cross-provider fee double-pay (audit N-H3): without it, a pending
-- Monnify fee row does not block a Flutterwave initialize (or vice
-- versa), so a user can start and pay both, and the second payment is
-- kept for nothing. The fee-initialize resume guard returns the existing
-- pending row; this index is the backstop for two concurrent initializes
-- (TOCTOU) — the second insert fails with a unique violation and the
-- function returns the row that won instead.
--
-- Partial: only fee rows (kind verification/sponsorship) that are still
-- pending. Checkout rows have no metadata.kind, so they are unaffected.
-- Provider is deliberately NOT part of the key: one pending fee per
-- kind+product, regardless of provider, is the whole point.
-- product_id is coalesced to '' because verification rows have no
-- product_id (NULLs are distinct in a unique index, so without the
-- coalesce two pending verification rows would not conflict).
--
-- Run once in the Supabase SQL editor. Idempotent (IF NOT EXISTS). If
-- it fails with a duplicate-key error, duplicate pending fee rows already
-- exist — resolve them first:
--   select user_id, metadata->>'kind' as kind,
--          coalesce(metadata->>'product_id','') as product_id, count(*)
--     from public.transactions
--    where type='debit' and status='pending'
--      and metadata->>'kind' in ('verification','sponsorship')
--    group by 1,2,3 having count(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS transactions_pending_fee_unique
  ON public.transactions (
    user_id,
    (metadata->>'kind'),
    (COALESCE(metadata->>'product_id', ''))
  )
  WHERE type = 'debit'
    AND status = 'pending'
    AND metadata->>'kind' IN ('verification', 'sponsorship');
