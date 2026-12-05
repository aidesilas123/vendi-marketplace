// supabase/functions/refile-verification/index.ts
//
// Re-files a REJECTED verification application with new documents — free,
// with no wallet PIN and no payment. The verification fee is one-time: a
// rejected applicant already paid, so the retry must not charge again and
// must not ask for the PIN (the PIN authorizes a money spend, and nothing
// is spent here).
//
// POST { document_type, document_url, selfie_url } with the user JWT.
// Returns { success: true } on a re-file.
//
// Rules (fail closed — a wrong re-file must never un-verify someone or
// jump the review queue):
//   - No verifications row for the caller → error. A first-time applicant
//     has nothing to re-file; they must pay through charge-verification-fee
//     or a gateway fee flow. This endpoint never creates a row, so it can
//     never give away a free first verification.
//   - Row status 'pending' → error. An application under review must not
//     be overwritten or re-queued through this endpoint.
//   - Row status 'approved' → error. An approved user must never be
//     un-verified by a re-submit.
//   - Row status 'stopped' (admin rejection) or 'rejected' → re-file: new
//     documents, status back to 'pending', updated_at stamped now. The
//     update is conditional on the row still being rejected, so an approval
//     landing between the read and the write cannot be overwritten.
//   - Any other status → error (unknown state; fail closed).
//
// No wallet touch, no fee, no PIN. Auth is the user's JWT only
// (verify_jwt = true); the caller can only ever re-file their own row
// (user_id filter), and the service-role client is used only because the
// verifications table is RLS-protected from direct client writes.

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

/** Errors safe to show the user as-is (validation / business rules). */
class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ success: false, error: 'Method not allowed' }, 405);
  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new UserError('Missing Authorization header', 401);
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new UserError('Unauthorized', 401);

    const body = await req.json().catch(() => ({}));
    const documentType = String(body.document_type ?? '');
    const documentUrl = String(body.document_url ?? '');
    const selfieUrl = String(body.selfie_url ?? '');
    // Same document types as charge-verification-fee — keep in sync.
    if (documentType !== 'id_card' && documentType !== 'admission_letter') {
      throw new UserError('Choose a valid document type');
    }
    if (!documentUrl || !selfieUrl) {
      throw new UserError('Upload your document and selfie first');
    }

    // One row per user (unique index on verifications.user_id).
    const { data: prior, error: priorError } = await supabase
      .from('verifications')
      .select('id, status')
      .eq('user_id', user.id)
      .limit(1);
    if (priorError) throw new Error(`Database Error (Verification): ${priorError.message}`);
    const row = prior && prior.length > 0 ? prior[0] : null;
    if (!row) {
      throw new UserError('No verification application found. Submit a first application to get verified.');
    }

    const status = String(row.status ?? '').toLowerCase();
    // H-15: the admin writes 'stopped' on rejection (admin-review-verification);
    // the fee flows historically checked 'rejected'. Accept both spellings.
    const isRejected = ['stopped', 'rejected'].includes(status);
    if (status === 'pending') {
      throw new UserError('Your application is still under review.');
    }
    if (status === 'approved') {
      throw new UserError('You are already verified.');
    }
    if (!isRejected) {
      throw new UserError('Your application cannot be re-submitted right now.');
    }

    // Re-file: new documents, back to pending. The update is conditional
    // on the row still being rejected, so an approval landing between the
    // read above and this write cannot be overwritten.
    const { data: updated, error: updateError } = await supabase
      .from('verifications')
      .update({
        document_type: documentType,
        document_url: documentUrl,
        selfie_url: selfieUrl,
        status: 'pending',
        updated_at: new Date().toISOString(),
      })
      .eq('id', row.id)
      .in('status', ['stopped', 'rejected'])
      .select('id');
    if (updateError) throw new Error('Could not re-file the verification');
    if (!updated || updated.length === 0) {
      throw new UserError('Your application changed while re-submitting. Please try again.');
    }

    return json({ success: true });
  } catch (e: any) {
    console.error('[refile-verification] error:', e?.message ?? e);
    if (e instanceof UserError) {
      return json({ success: false, error: e.message }, e.status);
    }
    return json({ success: false, error: 'Could not re-submit your verification. Please try again.' }, 500);
  }
});
