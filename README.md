# Vendi gap fixes — apply to the repo

Fixes gaps 1 and 2 from the Flutterwave README. Gap 3 (Monnify N2,000 cap) is
already in the repo. Gap 4 (Oracle proxy) cannot be fixed in code.

## What is in here

- `supabase/functions/refile-verification/` (NEW) — re-files a rejected
  verification free, with no PIN and no wallet charge. Only re-files when the
  caller's row is `rejected`; pending or approved rows are never touched.
- `supabase/functions/reconcile-withdrawals/index.ts` — when a Flutterwave
  withdrawal has no stored transfer id, looks the transfer up by the
  withdrawal reference (`GET /v3/transfers?reference=...`). If Flutterwave
  has no record of the reference, the row stays pending as NO_TRANSFER_ID.
- `src/app/verification/page.tsx` — on a free retry, calls
  `refile-verification` with the new documents instead of opening the PIN pad.

Checked against the repo at commit 8f879b6 (2026-12-01): the two modified
files differ from the repo ONLY by these fixes, so overwriting is safe.

## Apply steps

1. Copy the contents of the `gap-fixes` folder into `C:\Users\USER\Desktop\Vendi`,
   merging/overwriting. (Do not copy the `gap-fixes` folder itself in.)
2. Create the new function folder (CLI writes the deno.json for you; leave it
   alone, replace only index.ts — or just copy the folder in, it already has
   the matching deno.json):
   `npx supabase functions new refile-verification`
3. Add this block to `supabase/config.toml`:
   ```
   [functions.refile-verification]
   enabled = true
   verify_jwt = true
   import_map = "./functions/refile-verification/deno.json"
   entrypoint = "./functions/refile-verification/index.ts"
   ```
4. Deploy:
   `supabase functions deploy refile-verification`
   `supabase functions deploy reconcile-withdrawals`
5. Rebuild the APK (the verification page changed), then push.
