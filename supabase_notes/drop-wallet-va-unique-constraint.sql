-- supabase_notes/drop-wallet-va-unique-constraint.sql
--
-- Drops the unique constraint on wallets.virtual_account_number.
--
-- WHY: Flutterwave TEST mode returns the SAME mock virtual account number
-- (0067100155, bank "Mock Bank") for every virtual-account creation. The
-- second wallet that tried to save that number hit this unique rule and
-- the save failed with "The account number was created but could not be
-- saved" — the account existed at Flutterwave but Vendi could not store
-- it, so the wallet showed empty and the retry kept failing. Only the
-- first wallet ever created could save.
--
-- In LIVE mode Flutterwave returns a distinct real number per account, so
-- dropping this constraint loses nothing there. The number is still
-- unique per wallet in practice (one wallet row per user, one number per
-- row); the constraint was only ever a backstop, and in test mode it
-- actively blocks every wallet after the first.
--
-- The error "cannot drop index ... because constraint ... requires it"
-- means this is a CONSTRAINT (not a bare index), so DROP CONSTRAINT is
-- the right statement. DROP INDEX will not work on it.
--
-- Run once in the SQL editor. Safe to re-run (IF EXISTS).
-- After it runs, new wallet setups save their virtual account number
-- normally. Wallets that already failed keep their claimed
-- virtual_account_ref, so the next retry reuses the same request and
-- completes the same account instead of opening a second one.

alter table public.wallets
drop constraint if exists wallets_virtual_account_number_key;
