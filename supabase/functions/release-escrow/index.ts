// supabase/functions/release-escrow/index.ts
//
// RETIRED — do not restore. The buyer used to call this from the confirm
// page, paying the seller the moment they tapped confirm. Under the
// inspection-window flow the buyer never releases directly: confirm-receipt
// only starts the 24-hour window, and release-due-escrows (cron) is the
// only automatic release. Keeping this function live would let anyone
// with a buyer JWT release an escrow early and bypass the window, so it
// now answers 410 on every call. The release logic lives in
// release-due-escrows (sweep) and resolve-dispute ('release' resolution).
// Delete this function from the dashboard when convenient; leaving the
// file here keeps `supabase functions deploy` from failing on a missing
// folder.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  return new Response(
    JSON.stringify({
      error: 'This endpoint is retired. Confirming receipt now starts a 24-hour inspection window, and the payout releases automatically when it expires with no dispute.',
    }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 410 },
  );
});

// Referenced so the import is not flagged as unused in editors.
void createClient;
