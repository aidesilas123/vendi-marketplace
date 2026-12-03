# Vendi audit fixes — Critical N-C1 and Highs N-H1 to N-H12 (except N-H10)
# + Flutterwave-only payment switch (2026-12-03)

Built from the repo at commit c3279a2 (the gap-fixes commit). N-H6 was already
fixed and deployed earlier. N-H10 (revert the 2-minute inspection window to
24h) is NOT in here — held for a decision, revert at launch.

THIS ZIP REPLACES the audit-fixes zip sent 2026-12-02. Same audit fixes,
plus the Flutterwave-only switch below. If you already ran the SQL files
from the old zip, do not run them again. If you have not copied any files
from the old zip yet, use this one instead.

## Flutterwave-only switch (2026-12-03, Aide's call)

Monnify is no longer used — Flutterwave is the only payment provider
(Monnify needs CAC documents, Flutterwave Starter does not). The Monnify
CODE stays in the repo and stays deployed (functions, lib, fallback paths),
but the app never offers or calls Monnify anymore.

- `src/shared/Checkout/CheckoutBottomSheet.tsx` — provider picker removed;
  fee line, button and note are always Flutterwave.
- `src/app/buy/page.tsx` — online payment is Flutterwave only; the Monnify
  SDK loader, Monnify initiate branch and `monnify-checkout-initialize`
  call are removed; reconcile always hits `flutterwave-checkout-reconcile`.
- `src/app/verification/page.tsx` — Monnify button, fee row,
  `submitWithMonnify` and Monnify reconcile removed; wallet + Flutterwave
  only.
- `src/app/sponsorships/page.tsx` — `payMethod` is `'wallet' |
  'flutterwave'` only; Monnify button, fee row, `sponsorWithMonnify` and
  Monnify reconcile removed.
- `src/features/wallet/WithdrawPage.tsx` — the Payout provider selector is
  gone; payouts always send `provider: 'flutterwave'`.
- `src/features/wallet/useWallet.ts` — `useBanks()` takes no provider
  argument; it always fetches Flutterwave's bank list.
- `supabase/functions/process-withdrawal/index.ts` — default payout
  provider is now `'flutterwave'` (was `'monnify'`); the Monnify branch
  stays intact.
- `supabase/functions/list-banks/index.ts` and
  `supabase/functions/resolve-account/index.ts` — default provider is now
  `'flutterwave'` (was `'monnify'`); the Monnify branches stay intact.
  Deploy both (they are new in this zip).
- `src/shared/Navigation/AppShell.tsx`, `src/lib/pricing.ts`,
  `src/app/buy/success/page.tsx` — stale Monnify comments updated; the
  payment-return deep link now reconciles as Flutterwave.
- `src/lib/monnify.ts` untouched and still present; no function code
  deleted.

## What is in here (audit fixes)

- `supabase/functions/flutterwave-checkout-reconcile/index.ts` (N-C1, N-H4, N-H7)
  - N-C1: the late-payment refund now claims the row first with a conditional
    update setting `metadata.late_refund_paid = true` where still null, and
    only credits if the claim touched a row. Verify failures throw 500,
    currency must be NGN, the refund-row insert error is captured, the credit
    is reversed and the claim released on failure, returns 500 not
    `refunded:true`.
  - N-H4: lookup adds `.eq('metadata->>provider', 'flutterwave')`, so a
    Monnify row can no longer be settled through Flutterwave; mismatch
    returns the existing 404.
  - N-H7: a `processing` row older than 10 minutes (by `updated_at`) is
    reaped back to `pending` and re-enters through the normal claim +
    `existingEscrow` logic. The claim stamps `updated_at` so staleness is
    measured from the claim.
- `supabase/functions/flutterwave-webhook/index.ts` (N-H4, N-H12)
  - N-H4: lookup adds `.eq('metadata->>provider', 'flutterwave')`. A
    filtered-out row is answered 200-ignored (not 404, so Flutterwave does
    not retry a permanent provider mismatch forever); the 404 applies to
    the reconcile endpoint.
  - N-H12: the early 200 return now covers only `successful` rows. `failed`
    rows are routed to the reconcile with
    `flutterwaveTransactionId = ev.id`, so a late payment gets verified and
    refunded (or the escrow created) instead of stranding with Flutterwave.
- `supabase/functions/flutterwave-fee-reconcile/index.ts` (N-H5, N-H7, N-H8, N-H3)
  - N-H5: the verify catch now returns 500 with `success:false` instead of
    200 `paid:false`, so the webhook retries a failed verification.
  - N-H7: same stale-`processing` re-entry as the checkout reconcile.
  - N-H8: checks use `isRejected = ['stopped','rejected'].includes(status)`
    (the admin writes `stopped` on rejection).
  - N-H3: a verification no-op where the prior application was filed by a
    *different* payment (fee_reference mismatch) now refunds in full instead
    of keeping the money; a retry of the same payment still marks
    successful.
- `supabase/functions/flutterwave-fee-initialize/index.ts` (N-H8, N-H3)
  - N-H8: the free-retry check uses the same `isRejected` normalisation.
  - N-H3: the resume guard now finds any pending fee row for the same kind
    (+ product) regardless of provider via a shared `findPendingFeeRow`
    helper; a 23505 unique-violation on insert returns the winning row. A
    cross-provider pending row returns a 400 naming the pending provider
    and reference (the app opens the checkout for the provider it called,
    so handing it a MON- reference would strand the payment).
- `supabase/functions/refile-verification/index.ts` (N-H8, extra)
  - The PIN-free retry just deployed had the same `stopped` vs `rejected`
    bug: it only re-filed rows with status `rejected`, but the admin writes
    `stopped`, so actually-rejected users could never re-file. Same
    `isRejected` normalisation, and the conditional update now uses
    `.in('status', ['stopped','rejected'])`.
- `supabase/functions/process-withdrawal/index.ts` (N-H1, N-H2)
  - N-H1: the immediate-refund exception now requires a 4xx
    (`transferHttpStatus >= 400 && < 500`); 5xx stays pending. The
    duplicate guard also matches "already used", and a duplicate stays
    pending. Before refunding, a by-reference lookup
    (`GET /v3/transfers?reference=...`) must confirm Flutterwave has no
    record of the reference; a found transfer or a failed lookup stays
    pending.
  - N-H2: new server-side check (before the debit) that the bank code is on
    the chosen provider's bank list. A fetched list that lacks the code
    blocks the withdrawal; a list outage falls back to the account-name
    lookup already done. Default provider is now `'flutterwave'` (see the
    Flutterwave-only switch above).
- `src/features/wallet/useWallet.ts` (N-H2) — `useBanks()` always fetches
  Flutterwave's bank list; the SWR + localStorage caches are kept.
- `src/features/wallet/WithdrawPage.tsx` (N-H2) — no provider selector;
  payouts always use Flutterwave. Note: live Flutterwave payouts still
  need the Oracle proxy (separate gap); a live Flutterwave withdrawal
  fails at the transfer call and stays pending until the proxy exists.
  Sandbox payouts work.
- `supabase/functions/monnify-fee-initialize/index.ts` (N-H9) — the
  alreadyPaid / free re-file branch now selects `fee_paid` and only fires
  when `fee_paid === true`. A prior row with `fee_paid === false` falls
  through and starts a fresh payment.
- `supabase_notes/revoke-internal-notes-select.sql` (N-H11, NEW) —
  column-level revoke of `internal_notes` on public.disputes for anon and
  authenticated. Run once in the SQL editor. See the NOTE inside it first:
  the admin dashboard reads internal_notes with the anon key, so it loses
  the column too until its read moves to a service-role path.
- `src/app/dispute/page.tsx` (N-H11) — the disputes fetch uses an explicit
  column list instead of `select('*')`, excluding internal_notes and
  admin_notes. Note: this hides the "Admin note" box DisputeStatus
  renders (the decision reason); add admin_notes back to the list if the
  parties should keep seeing it — the SQL revoke only covers
  internal_notes.
- `supabase_notes/add-verification-status-constraint.sql` (N-H8, NEW) —
  CHECK constraint on verifications.status allowing only `pending`,
  `approved`, `stopped`. Check first that no live row carries another
  status (query in the file header), or the constraint fails to create.
- `supabase_notes/add-pending-fee-unique-index.sql` (N-H3, NEW) — partial
  unique index on pending fee rows (provider excluded, `product_id`
  coalesced so verification rows conflict). Fails to create if duplicate
  pending fee rows already exist; check first (query in the file header).

## Apply steps

1. Copy the contents of this folder into the repo checkout,
   merging/overwriting at the same paths.
2. Run the three SQL files in the Supabase SQL editor, in this order:
   `add-verification-status-constraint.sql`,
   `add-pending-fee-unique-index.sql`,
   `revoke-internal-notes-select.sql` (read its NOTE about the admin
   dashboard first).
3. Deploy the functions (9 now, was 7 — list-banks and resolve-account
   are new):
   `supabase functions deploy flutterwave-checkout-reconcile`
   `supabase functions deploy flutterwave-fee-reconcile`
   `supabase functions deploy flutterwave-webhook`
   `supabase functions deploy flutterwave-fee-initialize`
   `supabase functions deploy refile-verification`
   `supabase functions deploy process-withdrawal`
   `supabase functions deploy monnify-fee-initialize`
   `supabase functions deploy list-banks`
   `supabase functions deploy resolve-account`
4. Rebuild the APK (buy, verification, sponsorships, withdraw, wallet and
   dispute pages changed), then push.

NOT fixed here: N-H10 (2-minute window, held for a decision — keep 2
minutes for testing, revert at launch), Mediums, Lows. The old 2026-11-27
audit findings on the Monnify path (C1, H1, H2) no longer affect any app
flow, because the app never calls Monnify anymore — but the Monnify
functions are still deployed, so removing them is a separate cleanup if
wanted. Known residuals: a crash between the product SOLD claim and the
escrow insert leaves the listing SOLD with no escrow (money safe, manual
listing fix); the shared `refundFee` helper still throws after crediting on
ledger-insert failure; a second sponsorship payment still extends +7 days
(documented renewal behaviour).
