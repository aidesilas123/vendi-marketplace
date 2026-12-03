# Seller handover codes — both directions (2026-12-03)

A 6-digit code proves the item changed hands at a meetup, so neither
side can lie about it. Base: repo HEAD c3279a2. Every function file
esbuild parse-clean. The SQL was not run against a live database.

## How it works

- **Forward (seller to buyer):** after payment, the buyer's order page
  shows their 6-digit code ("Show this code to the seller when you
  collect your item"). The seller taps "Confirm handover" and types the
  code in. On a match, the inspection window starts (same window as
  confirm-receipt) and the buyer can no longer cancel — only dispute.
  The buyer can still tap confirm receipt directly (the fallback if the
  code is locked or the seller never asks).
- **Return (buyer to seller):** when the admin decides a refund in
  inspection, resolve-dispute mints a 6-digit return code for the
  seller. The seller's dispute page shows it ("Read this code out to
  the buyer"). The buyer types it in and the refund moves in full.
  The seller's old "I received the item back" tap is gone — the code
  is the proof now. An admin can still force the release with a reason.
- **Codes:** one row per deal per direction in `handover_codes`
  (unique on transaction + kind). The buyer reads only 'handover'
  codes, the seller only 'return' codes — neither side can read the
  other's code. 5 wrong tries locks a code; a lock never bricks a deal
  (forward falls back to confirm receipt, return falls back to admin
  force). A code sent over chat without meeting still proves consent,
  not physical presence — that is the known limit.

## Apply steps

1. FIRST run `npx supabase functions new confirm-handover` (creates
   the folder, the config block and deno.json). Do this BEFORE copying
   the zip contents, or the CLI will complain the folder exists.
2. Copy the contents of this folder into `C:\Users\USER\Desktop\Vendi`.
   The zip's `confirm-handover/index.ts` replaces the generated one.
3. Run `supabase_notes/handover-codes.sql` in the Supabase SQL editor.
   It MUST run before the functions are deployed — they all read or
   write the new table, and calls fail loudly without it.
4. Deploy the 3 functions:
   `supabase functions deploy confirm-handover confirm-return resolve-dispute`
5. Rebuild the APK and push.

## Notes

- `resolve-dispute` in this zip ALREADY contains the atomic rewrite
  from chatgpt-fixes.zip plus the return-code mint. If you already
  applied chatgpt-fixes, this just adds the return code on top. If
  you have not, this file alone covers both.
- The 2-minute inspection window now lives in TWO files:
  confirm-receipt and confirm-handover (same TEST ONLY constant and
  "2-minute" wording). Revert BOTH to 24 hours before launch.
- The seller return code loads when the awaiting-return view opens;
  if the code row is created after the seller opened the page, it
  appears on reopen, not live.
