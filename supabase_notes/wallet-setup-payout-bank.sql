-- supabase_notes/wallet-setup-payout-bank.sql
--
-- Wallet setup (Part 1): the user's own bank account for payouts and
-- withdrawals, collected in setup step 3 and saved by the
-- save-payout-bank edge function.
--
-- RUN FIRST, before deploying save-payout-bank and before applying the
-- wallet files. The save function writes these columns, and the wizard
-- reads payout_account_number to decide whether setup is complete.
-- Idempotent (IF NOT EXISTS); safe to re-run.
--
-- What this adds (all on public.wallets):
--   payout_bank_code       — Flutterwave bank code, e.g. 044
--   payout_bank_name       — bank name as shown in the picker
--   payout_account_number  — 10-digit account number
--   payout_account_name    — account holder name from resolve-account
--
-- No RLS change: wallets_select_own (own row only) already covers the new
-- columns for reads, and there is still no client write of any kind — the
-- save goes through save-payout-bank (service role), like every other
-- wallet write. No new secret: the function needs no key of its own.

alter table public.wallets
  add column if not exists payout_bank_code text;

alter table public.wallets
  add column if not exists payout_bank_name text;

alter table public.wallets
  add column if not exists payout_account_number text;

alter table public.wallets
  add column if not exists payout_account_name text;
