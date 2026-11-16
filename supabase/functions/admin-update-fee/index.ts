// supabase/functions/admin-update-fee/index.ts
//
// Admin-only platform fee change, for the Overview "Platform fee" card
// dropdown (0–10%) and later the Settings page form.
//
// POST { scope: 'global' | 'institution', university_id?, fee } with
// the admin's JWT. Requires users.is_admin = true for the caller.
//   scope 'global' — updates platform_settings (id = 1). This is the
//     fee the Overview shows when "All institutions" is picked, and
//     the fallback the app uses when an institution has no row.
//   scope 'institution' — updates that institution's
//     institution_settings row (university_id is the lowercase
//     institutions.id). If the row does not exist yet it is created
//     (is_active true — the institution is selectable in the switcher,
//     so its settings are live). An existing row keeps its other flags
//     untouched; only platform_fee_percentage changes.
// fee is a whole number, 0–10. The fee a deal pays is always the
// listing's institution's fee (or the global fallback), resolved at
// checkout time — changing it here takes effect on the next deal.
//
// SCAFFOLDING: run `npx supabase functions new admin-update-fee` first,
// then replace the generated index.ts with this file (no deno.json is
// shipped here — the user scaffolds functions with the CLI).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    // Admin-only: the caller's users row must have is_admin = true.
    const { data: caller, error: callerError } = await supabase
      .from('users')
      .select('is_admin')
      .eq('id', user.id)
      .maybeSingle();
    if (callerError || !caller?.is_admin) {
      return json({ ok: false, error: 'Admin access required' }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const scope = String(body?.scope ?? '');
    const universityId = String(body?.university_id ?? '').trim().toLowerCase();
    const fee = Number(body?.fee);
    if (scope !== 'global' && scope !== 'institution') {
      throw new Error("scope must be 'global' or 'institution'");
    }
    if (!Number.isInteger(fee) || fee < 0 || fee > 10) {
      throw new Error('fee must be a whole number from 0 to 10');
    }

    if (scope === 'global') {
      const { data: updated, error: updateError } = await supabase
        .from('platform_settings')
        .update({ platform_fee_percentage: fee })
        .eq('id', 1)
        .select('id');
      if (updateError) throw new Error(`Failed to update the global fee: ${updateError.message}`);
      if (!updated || updated.length === 0) throw new Error('No global settings row (id = 1) found');
      return json({ ok: true, scope, fee, message: `Global platform fee set to ${fee}%.` });
    }

    // Institution scope: the institution must exist, and its settings
    // row is updated — or created if this is its first fee change.
    if (!universityId) throw new Error('university_id is required for institution scope');
    const { data: inst, error: instError } = await supabase
      .from('institutions')
      .select('id')
      .eq('id', universityId)
      .maybeSingle();
    if (instError || !inst) throw new Error(`Unknown institution: ${universityId}`);

    const { data: updated, error: updateError } = await supabase
      .from('institution_settings')
      .update({ platform_fee_percentage: fee })
      .eq('university_id', universityId)
      .select('university_id');
    if (updateError) throw new Error(`Failed to update the fee: ${updateError.message}`);
    if (!updated || updated.length === 0) {
      const { error: insertError } = await supabase
        .from('institution_settings')
        .insert({
          university_id: universityId,
          platform_fee_percentage: fee,
          is_launch_promo_active: false,
          is_active: true,
        });
      if (insertError) throw new Error(`Failed to create the fee row: ${insertError.message}`);
    }

    return json({ ok: true, scope, university_id: universityId, fee, message: `Platform fee set to ${fee}% for ${universityId.toUpperCase()}.` });
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Fee update failed';
    console.error('[admin-update-fee]', message);
    return json({ ok: false, error: message }, 400);
  }
});
