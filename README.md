# Vendi old-audit Monnify fixes — C1, H1, H2 (2026-11-27 audit)

Built from the repo at commit c3279a2. These fix the three remaining High/Critical
findings on the Monnify path. The app no longer calls Monnify (Flutterwave-only
since 2026-12-03), but these functions are still deployed, so the holes were
still reachable by a direct caller. Monnify code is kept, fixed in place.

## What is in here

- `supabase/functions/monnify-checkout-reconcile/index.ts` (C1, H1)
  - C1: after verifying with Monnify, the response's `paymentReference` must
    equal the row's `paymentReference`, and a caller-supplied Monnify
    transaction reference must match the response's `transactionReference`.
    Mismatch throws, so one PAID Monnify payment can no longer fund many
    checkout rows.
  - H1: the row is claimed pending → processing (conditional update) BEFORE
    the product is marked SOLD or the escrow inserted. On escrow-insert
    failure the product is restored to ACTIVE and the buyer refunded, instead
    of the listing staying SOLD with no escrow.
  - Also: a `processing` row stuck over 10 minutes is reaped back to `pending`
    so a crash no longer strands a paid row (mirrored from the Flutterwave
    fixes).
- `supabase/functions/monnify-fee-reconcile/index.ts` (C1, H2)
  - C1: same two reference checks — a mismatch returns `paid: false` and
    changes no state, so one PAID payment can no longer fulfil many fee rows.
  - H2: the row is claimed pending → processing BEFORE the fee effect is
    applied. Fulfilment runs in try/catch and any failure refunds in full.
    The sponsorship update is guarded by status ACTIVE/APPROVED with a refund
    if it touches 0 rows; the verification insert re-checks in case another
    path filed it first.
  - Same stale-processing reaper as above.

## One caveat

The C1 check trusts that Monnify's transaction verify response carries a
`paymentReference` field. No code in the repo reads that field today, so it
is unproven against a live Monnify response. If the field were ever absent,
reconciles would fail loudly (500 / `paid: false`), never silently
mis-settle. Monnify is unused by the app, so nothing user-facing depends on
this path.

## Not fixed here

`refundFee`'s refund-ledger insert still has no error capture (old audit
M22). The monnify-webhook was not touched — per the audit it looks rows up
by `ev.paymentReference` first, so it was already safe from C1.

## Apply steps

1. Copy the contents of this folder into the repo checkout,
   merging/overwriting at the same paths.
2. Deploy the two functions:
   `supabase functions deploy monnify-checkout-reconcile`
   `supabase functions deploy monnify-fee-reconcile`
3. No APK rebuild needed (no app files changed). Push the two files with
   the next push.
