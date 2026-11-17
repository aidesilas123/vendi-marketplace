// supabase/functions/admin-update-terms/index.ts
//
// NEW — the admin dashboard's terms editor. The terms and conditions
// (and the privacy policy) live in the database (terms_documents), not
// in code, so the admin can update them without a deploy. The app and
// the landing page read the same row — one source of truth — and show
// "Updated <Month Year>" from the edit date.
//
// POST { slug: 'terms' | 'privacy', title?, content } with the admin's
// JWT. verify_jwt = false — the function does its own getUser +
// is_admin check, like resolve-dispute. The content is Markdown (the
// app and landing render it with a small shared renderer). Upserts the
// row and stamps updated_at + updated_by.
//
// SCAFFOLDING: run `npx supabase functions new admin-update-terms`
// first, then replace the generated index.ts with this file. Then set
// verify_jwt = false in config.toml for this function. Run
// supabase_notes/terms-documents.sql once first (creates the table).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const ALLOWED_SLUGS = ['terms', 'privacy'];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    const { data: caller, error: callerError } = await supabase
      .from('users')
      .select('is_admin')
      .eq('id', user.id)
      .maybeSingle();
    if (callerError || !caller?.is_admin) {
      return json({ success: false, error: 'Admin access required' }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const slug = String(body?.slug ?? '').trim().toLowerCase();
    const title = String(body?.title ?? '').trim();
    const content = String(body?.content ?? '');
    if (!ALLOWED_SLUGS.includes(slug)) {
      throw new Error(`slug must be one of: ${ALLOWED_SLUGS.join(', ')}`);
    }
    if (!content.trim()) throw new Error('content is required');
    if (content.length > 200_000) throw new Error('content is too long (200,000 characters max)');

    const nowIso = new Date().toISOString();
    const row: Record<string, unknown> = {
      slug,
      content,
      updated_at: nowIso,
      updated_by: user.id,
    };
    if (title) row.title = title;

    const { error: upsertError } = await supabase
      .from('terms_documents')
      .upsert(row, { onConflict: 'slug' });
    if (upsertError) throw new Error(`Could not save the document: ${upsertError.message}`);

    return json({ success: true, slug, updated_at: nowIso });
  } catch (error: any) {
    console.error('[admin-update-terms] error:', error?.message ?? error);
    return json({ success: false, error: error?.message ?? 'Could not save the document' }, 400);
  }
});
