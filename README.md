# Audit fix-all, C2 track — vendi-security-audit-2026-12-03

Follow-up to the main `audit-fixes-2026-12-03` zip. Applies ON TOP of it:
apply the main zip first, then this one. Flutterwave is the only payment
provider in this batch. Monnify code stays in the repo, unused. The
2-minute inspection window is NOT changed (test only, reverts to 24 hours
at launch).

## What is in this zip (21 files)

- 8 edge functions: `manage-pin`, `broadcast`, `admin-nudge-dispute`,
  `admin-update-fee`, `monnify-fee-reconcile`, `upload-media`,
  `embed-listing`, `visual-search`
- 6 app files: `src/lib/uploadMedia.ts` (NEW), `src/shared/ImageUploader/
  ImageUploader.tsx`, `src/app/chats/page.tsx`,
  `src/app/verification/page.tsx`, `src/app/complete-profile/page.tsx`,
  `src/app/profile/edit/page.tsx`
- 4 SQL files: `supabase_notes/messages-moderation-trigger.sql` (NEW),
  `supabase_notes/admin-threads-unique.sql` (NEW),
  `supabase_notes/pin-lockout.sql`, `supabase_notes/pin-verification-lock.sql`
- 3 Android files: `android/app/build.gradle`,
  `android/app/proguard-rules.pro`, `android/app/src/main/AndroidManifest.xml`

## Step 1 — Copy the files into the checkout

Copy every file in this zip over the same path in
`C:\Users\USER\Desktop\Vendi`. Do not copy the README itself anywhere.

## Step 2 — Run the SQL files (Supabase SQL editor)

Run AFTER the main zip's SQL groups 0–4 (admin_threads must exist first —
it is created by the main batch's `rls-policies.sql`). All four are
idempotent; re-running is safe.

- `supabase_notes/pin-lockout.sql` — lockout escalation (15 min → 1 h →
  24 h) + `reset_pin_lockout` admin reset. Must run before deploying
  manage-pin (the function reads the new `lockout_count` column).
- `supabase_notes/pin-verification-lock.sql` — comment-only change
  (2 minutes → 5 minutes, matching the code). No code value changed.
- `supabase_notes/messages-moderation-trigger.sql` (NEW) — H-12: a
  BEFORE INSERT OR UPDATE trigger on `public.messages` rejecting phone
  numbers, wa.me/Telegram/Instagram links, bare URLs and social
  handles. Verify after running with the queries in the file header
  (as a signed-in test user in a real deal thread, NOT as postgres):
  a message with a phone number must fail to insert, and "Price is
  50000, call me when you are at the gate" must still send.
- `supabase_notes/admin-threads-unique.sql` (NEW) — N-L9 backfill: adds
  the `admin_threads (admin_id, user_id)` unique constraint only if it
  does not exist yet. (The current `rls-policies.sql` already defines
  it, so on a fresh database this is a no-op; it matters only for
  databases created from an older copy. If the ALTER fails with a
  unique-violation, find the duplicate pairs with the query in the
  file comments first.)

## Step 3 — Deploy the changed functions

Deploy these 8 functions: `manage-pin`, `broadcast`,
`admin-nudge-dispute`, `admin-update-fee`, `monnify-fee-reconcile`,
`upload-media`, `embed-listing`, `visual-search`. (monnify-fee-reconcile
is also in the main zip — this copy applies on top of it.) Deploy-order
blockers: pin-lockout.sql must be live BEFORE manage-pin;
admin-audit-log.sql (main zip, Group 5) must be live BEFORE broadcast
and admin-update-fee (both write `admin_audit_log` rows).

No new secrets are needed. upload-media already required
CLOUDINARY_CLOUD_NAME / CLOUDINARY_UPLOAD_PRESET as Supabase secrets;
broadcast already required BROADCAST_SECRET and
FIREBASE_SERVICE_ACCOUNT.

## Step 4 — Rebuild the APK and push

Rebuild the APK (the 6 app files changed) and push the repo. `git push`
is not deploy — functions still need Step 3, SQL still needs Step 2.

## Behaviour changes to know about

- H-12: chat messages containing phone numbers, wa.me/Telegram/
  Instagram links, bare URLs or social handles are now REJECTED by the
  database trigger (the chats page shows the trigger's error). Admin
  threads and service-role inserts are exempt. This is a deny-list
  backstop, not AI judgement — harassment/threat detection still lives
  in the gatekeeper review flow.
- M-06: uploads now go through the upload-media edge function (listing
  photos, chat photos/videos/voice notes, verification docs, avatars).
  The unsigned Cloudinary preset is no longer in any client file.
  EXCEPTION: signup still uploads the avatar direct to Cloudinary —
  the avatar is picked before the account exists, so there is no JWT
  yet and upload-media cannot be used there. Rotating the preset or
  adding a pre-auth upload endpoint is a separate decision.
- M-27: FIRST-TIME PIN set now requires an email OTP on top of the
  JWT. The app does NOT send one yet — `src/features/wallet/
  WithdrawPage.tsx` calls `manage-pin` `set` with no `otp`, so
  first-time PIN set returns 400 until the app sends it (call
  `supabase.auth.signInWithOtp({ email, options: { shouldCreateUser:
  false } })`, collect the 6-digit code, pass it as `otp`). PIN change
  (current PIN known) and PIN verify are unaffected. Email OTP must be
  enabled in Supabase Auth settings. Lockouts now escalate: 1st 15
  minutes, 2nd 1 hour, 3rd and later 24 hours; a successful verify
  resets the level, and an admin can reset it with the new
  `reset_pin_lockout` RPC (the admin dashboard still needs a
  service-role call path for it).
- M-10: already fixed by the main batch — resolve-account and
  list-banks already fail closed (10/day, 503 on limiter error). No
  files changed for them here.
- L10: every fee change and every broadcast now writes one
  `admin_audit_log` row. Second approval for fee changes is NOT
  implemented — that is a product decision for the admin dashboard.
- L11: the release build now minifies (`minifyEnabled true`,
  `shrinkResources true`) and signs from environment variables only
  (VENDI_KEYSTORE_FILE, VENDI_KEYSTORE_PASSWORD, VENDI_KEY_ALIAS,
  VENDI_KEY_PASSWORD). A build without those variables produces an
  UNSIGNED release APK instead of failing. TEST the release build on a
  device before shipping — R8 can strip reflective code (keep rules
  for Capacitor/Cordova/WebView/Firebase are in proguard-rules.pro).
  `android:debuggable="false"` is now set in the manifest. CI still
  builds debug (`assembleDebug` in build-apk.yml) — switch it to
  `assembleRelease` once the four secrets are in GitHub secrets.
- L13: the true PIN-verification lock expiry is 5 minutes; the stale
  "2 minutes" comments are corrected. No code value changed.
- N-L9: the admin_threads unique constraint already exists in the
  current `rls-policies.sql`; the new SQL file is only a backfill.

## His actions (not code — do these separately)

- CG-L4 — delete the debug pages and untrack supabase/.temp/. A zip
  cannot delete files, so run these in the checkout (from the repo
  root), then commit:
    git rm src/app/push-debug/page.tsx src/app/test-modal/page.tsx
    git rm -r --cached supabase/.temp/
  then add this line to `.gitignore` (it has no .temp entry today):
    supabase/.temp/
- H-25 — legacy PIN hashes. Run this live query first:
    select count(*) as legacy_pin_rows
    from public.wallets
    where pin_hash is not null
      and pin_hash not like 'pbkdf2-sha256$%';
  The legacy paths in manage-pin (`legacyHashPin` and the PBKDF2-100k
  `hashPinOldPbkdf2` path) may be deleted ONLY if that query returns
  zero. If any rows remain, force those users to reset their PIN
  first, then re-run the query until it returns zero. (List them with:
  select user_id, left(pin_hash, 20) as pin_hash_prefix,
  length(pin_hash) as pin_hash_length from public.wallets where
  pin_hash is not null and pin_hash not like 'pbkdf2-sha256$%';)
- CR-2 code part — there is none left in code: nothing in the repo
  imports or calls simulate.js (only three comments in
  monnify-webhook mention it), and the webhook funding verification
  (the code half of the fix) is already in place. The remaining
  CR-2 items are all his actions, not code: rotate the Monnify API
  key + secret, make the repo private, delete simulate.js and scrub
  history with git filter-repo, audit transactions for wallet credits
  with no matching Monnify settlement.
- L11 (continued) — generate a private release keystore, keep it in
  GitHub secrets (the four VENDI_KEYSTORE_* variables above), delete
  `android/app/debug.keystore` from tracking (`git rm --cached
  android/app/debug.keystore`), rotate the assetlinks.json
  fingerprint to the release key, and restrict the
  google-services.json API key by package name + SHA-1.

## NOT FIXED IN THIS TRACK (and why)

- M-27 idempotency keys on sponsor-listing / charge-verification-fee
  and rate limits on process-withdrawal / resolve-account / list-banks
  were outside this track's manage-pin scope (the resolve-account and
  list-banks limiters were already in the main batch).
- admin-nudge-dispute's service-role token comparison was plain `===`
  (same class as L6) — fixed here with the same constant-time helper.
- No live verification was possible: no Postgres in the VM, no edge
  function was deployed, no upload was run end to end. After deploy,
  check on a device/sandbox: one photo upload per routed path
  (listing, chat photo, chat video, voice note, verification doc,
  avatar), a 413 on an oversized visual-search photo, a rejection of
  a non-Cloudinary image_url to embed-listing, and the moderation
  trigger queries in the SQL file header.

## Verification done by the coordinator

- Every changed TS/TSX file (14 files) was parse-checked with esbuild
  — all pass. TypeScript type-check was not possible (TypeScript is
  not installed in the clone and npx refuses to fetch it).
- Every SQL file was read in full. The pin-lockout CASE logic was
  checked: the new-lock level and the lock duration both use the old
  count + 1, so they agree. The moderation trigger's bypass
  (`auth.jwt()` service-role/null, admin threads) matches
  messages-column-lock.sql exactly. The admin-threads backfill checks
  pg_constraint for a unique constraint on exactly (admin_id,
  user_id). The monnify-fee-reconcile diff against the staging
  original shows exactly two changes (helper added, comparison
  replaced). The chats (137 lines) and verification (38 lines) diffs
  contain only the intended upload-path changes.
- No SQL was executed or syntax-checked against a live parser. No
  live verification was possible.
