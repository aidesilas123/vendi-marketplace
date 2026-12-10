-- supabase_notes/flutterwave-virtual-account.sql
--
-- Permanent Flutterwave virtual account numbers for wallets.
--
-- RUN FIRST, before deploying the new edge functions
-- (flutterwave-virtual-account-create, flutterwave-virtual-account-reconcile)
-- and before applying the wallet page files. The create function writes
-- virtual_account_ref / virtual_account_order_ref, and the webhook routes
-- transfers by virtual_account_ref — all three columns must exist first.
-- Idempotent (IF NOT EXISTS); safe to re-run.
--
-- What this adds:
--   wallets.virtual_account_ref        — OUR routing key: the FLW-VA-...
--     tx_ref passed to Flutterwave at creation, returned by Flutterwave
--     on every transfer to the account. The webhook matches it to the
--     wallet that owns the account. Unique: one account belongs to
--     exactly one wallet.
--   wallets.virtual_account_order_ref  — Flutterwave's order_ref
--     (URF_...) from the create response, for get/update/recovery calls
--     and for finding the account in the Flutterwave dashboard.
--   transactions_va_credit_flw_tx_unique — backstop: one credit row per
--     Flutterwave transaction id for virtual-account funding. A second
--     credit for the same payment cannot be inserted even if the
--     gate-row claim above it ever fails.
--
-- No RLS change: wallets_select_own (own row only) plus the whole-table
-- SELECT grant to authenticated already cover the new columns, so the
-- wallet page reads them like virtual_account_number. No client writes:
-- balances and account numbers move only through edge functions
-- (service role), as before.
-- No new secret: the functions reuse FLUTTERWAVE_SECRET_KEY (and the
-- existing FLUTTERWAVE_WEBHOOK_SECRET in the webhook).

alter table public.wallets
  add column if not exists virtual_account_ref text;

alter table public.wallets
  add column if not exists virtual_account_order_ref text;

create unique index if not exists wallets_virtual_account_ref_unique
  on public.wallets (virtual_account_ref)
  where virtual_account_ref is not null;

create unique index if not exists transactions_va_credit_flw_tx_unique
  on public.transactions ((metadata->>'flutterwave_transaction_id'))
  where type = 'credit'
    and metadata->>'kind' = 'virtual_account_funding';

-- Sanity checks (run after, expect 0 rows each):
--   select count(*) from public.wallets where virtual_account_ref is not null
--     and virtual_account_number is null;
--     -- in-flight creations only; a stuck row means a create crashed
--     -- after claiming — the next "Get account number" tap reuses it.
--   select virtual_account_ref, count(*) from public.wallets
--     where virtual_account_ref is not null
--     group by 1 having count(*) > 1;
