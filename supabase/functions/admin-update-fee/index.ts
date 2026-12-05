// supabase/functions/admin-update-fee/index.ts
//
// Admin-only platform fee change, for the Overview "Platform fee" card
// dropdown (0–10%) and later the Settings page form.
//
// L10: every successful fee change writes one row to
// public.admin_audit_log (action 'fee.change') with the old and new
// fee percent, so a fee move is always on the record. The audit write
// is best-effort — it is logged loudly if it fails, but it never
// reports a saved fee change as failed (the change already happened).
// Second approval for fee changes is NOT implemented here: that is a
// product decision for the admin dashboard, not a change to this
// function.
//
// POST { scope: 'global' | 'institution', university_id?, fee } with
// the admin's JWT. Requires users.is_admin = true for the caller.
//   scope 'global' — the master switch: updates platform_settings
//     (id = 1) AND every institution_settings row to the same fee, so
//     "All institutions" means all of them. The cascade runs once,
//     now — an institution set differently afterwards keeps its own
//     fee until the next master change. Only platform_fee_percentage
//     changes; the rows' other flags are untouched.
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

    // L10: audit row for every successful fee change
    // (public.admin_audit_log — supabase_notes/admin-audit-log.sql).
    // Best-effort: a failed audit write is logged loudly but never
    // turns a saved fee change into an error response.
    const writeAudit = async (row: { action: string; target_type: string; target_id: string; details: Record<string, unknown> }) => {
      try {
        const { error } = await supabase.from('admin_audit_log').insert({
          admin_id: user.id,
          action: row.action,
          target_type: row.target_type,
          target_id: row.target_id,
          details: row.details,
        });
        if (error) console.error('[admin-update-fee] audit insert failed:', error.message);
      } catch (e) {
        console.error('[admin-update-fee] audit insert threw:', e);
      }
    };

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
      // The master switch: the global row AND every institution row
      // move together. If the cascade below fails after the global
      // row was saved, the error says so plainly — re-running the
      // same change finishes it (the write is idempotent).
      // L10: read the old global fee first, for the audit row.
      const { data: oldGlobal } = await supabase
        .from('platform_settings')
        .select('platform_fee_percentage')
        .eq('id', 1)
        .maybeSingle();
      const oldFee = oldGlobal?.platform_fee_percentage ?? null;

      const { data: updated, error: updateError } = await supabase
        .from('platform_settings')
        .update({ platform_fee_percentage: fee })
        .eq('id', 1)
        .select('id');
      if (updateError) throw new Error(`Failed to update the global fee: ${updateError.message}`);
      if (!updated || updated.length === 0) throw new Error('No global settings row (id = 1) found');

      const { data: instRows, error: instListError } = await supabase
        .from('institution_settings')
        .select('university_id');
      if (instListError) throw new Error(`Global fee saved, but the institution rows could not be read: ${instListError.message}`);
      const ids = (instRows ?? []).map((r) => r.university_id).filter(Boolean);
      let cascaded = 0;
      if (ids.length > 0) {
        const { data: cascadedRows, error: cascadeError } = await supabase
          .from('institution_settings')
          .update({ platform_fee_percentage: fee })
          .in('university_id', ids)
          .select('university_id');
        if (cascadeError) throw new Error(`Global fee saved, but the cascade to institutions failed: ${cascadeError.message}`);
        cascaded = cascadedRows?.length ?? 0;
      }
      await writeAudit({
        action: 'fee.change',
        target_type: 'platform_settings',
        target_id: '1',
        details: {
          scope: 'global',
          old_fee_percent: oldFee,
          new_fee_percent: fee,
          institutions_updated: cascaded,
        },
      });
      return json({ ok: true, scope, fee, institutions_updated: cascaded, message: `Global platform fee set to ${fee}% — all ${cascaded} institution${cascaded === 1 ? '' : 's'} updated.` });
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

    // L10: read the old fee first, for the audit row (null when the
    // settings row does not exist yet and is created below).
    const { data: oldRow } = await supabase
      .from('institution_settings')
      .select('platform_fee_percentage')
      .eq('university_id', universityId)
      .maybeSingle();
    const oldFee = oldRow?.platform_fee_percentage ?? null;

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

    await writeAudit({
      action: 'fee.change',
      target_type: 'institution_settings',
      target_id: universityId,
      details: {
        scope: 'institution',
        university_id: universityId,
        old_fee_percent: oldFee,
        new_fee_percent: fee,
      },
    });

    return json({ ok: true, scope, university_id: universityId, fee, message: `Platform fee set to ${fee}% for ${universityId.toUpperCase()}.` });
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Fee update failed';
    console.error('[admin-update-fee]', message);
    return json({ ok: false, error: message }, 400);
  }
});
