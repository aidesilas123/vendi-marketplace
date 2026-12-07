-- supabase_notes/add-pending-wallet-funding-unique-index.sql
--
-- One pending wallet funding per user + amount. Stops the double-pay
-- on two concurrent fund initializes (TOCTOU): without it, two
-- initializes at the same moment can both insert a pending funding row
-- for the same user and amount, and the user can pay both while only one
-- is needed. The wallet-fund-initialize resume guard returns the
-- existing pending row; this index is the backstop — the second insert
-- fails with a unique violation and the function returns the row that
-- won instead.
--
-- Partial: only wallet funding rows (kind wallet_funding) that are still
-- pending. Checkout and fee rows are unaffected.
-- funding_amount is stored as a number in metadata, so the text value
-- is stable for the same amount.
--
-- Run once in the Supabase SQL editor, before deploying the new
-- flutterwave-wallet-fund-initialize function. Idempotent
-- (IF NOT EXISTS). If it fails with a duplicate-key error, duplicate
-- pending funding rows already exist — resolve them first:
--   select user_id, metadata->>'funding_amount' as funding_amount, count(*)
--     from public.transactions
--    where type='debit' and status='pending'
--      and metadata->>'kind' = 'wallet_funding'
--    group by 1,2 having count(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS transactions_pending_wallet_funding_unique
  ON public.transactions (
    user_id,
    (metadata->>'kind'),
    (metadata->>'funding_amount')
  )
  WHERE type = 'debit'
    AND status = 'pending'
    AND metadata->>'kind' = 'wallet_funding';
