import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// supabase/functions/embed-listing/index.ts
//
// Fingerprints one listing photo with Jina (jina-embeddings-v5-omni-small,
// 1024 dims) and stores it in product_image_embeddings for visual search.
// Called fire-and-forget from submitProductAction after a listing is saved;
// a failure here must never block saving the listing (the app ignores it).
//
// M8: per-user + per-IP rate limits (fail-closed), a Cloudinary-only URL
// allowlist, and the listing must be ACTIVE or APPROVED before embedding.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const JINA_URL = 'https://api.jina.ai/v1/embeddings';
const JINA_MODEL = 'jina-embeddings-v5-omni-small';
const DIMS = 1024;

// Embedding is one call per listing save; 30/hour per user and 100/hour
// per IP leave generous headroom while stopping quota-burn.
const RATE_LIMIT_PER_USER_PER_HOUR = 30;
const RATE_LIMIT_PER_IP_PER_HOUR = 100;

const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

/** Deterministic uuid for a string (here: the client IP). check_rate_limit
 * takes a uuid, and the IP itself must never be stored — SHA-256 the
 * namespaced value and format the first 16 bytes as a uuid. Same pattern
 * as flutterwave-webhook / waitlist-join. */
async function uuidFromString(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Client IP: first hop of X-Forwarded-For (Supabase sets it), else
 * CF-Connecting-IP, else 'unknown' (all such callers share one bucket —
 * still rate-limited, just together). */
function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const cf = req.headers.get('cf-connecting-ip')?.trim();
  if (cf) return cf;
  return 'unknown';
}

/** Fail-CLOSED rate limit via the check_rate_limit RPC: counts AND records
 *  the call in one transaction, serialized per (user, fn). A DB error
 *  returns 503 — a broken rate-limit table must not silently allow
 *  unlimited paid Jina calls. Throws an error with .status set. */
async function enforceRateLimit(userId: string, fn: string, limit: number) {
  let allowed: boolean;
  try {
    const { data, error: rlError } = await supabase.rpc('check_rate_limit', {
      p_user_id: userId,
      p_fn: fn,
      p_limit: limit,
      p_window_minutes: 60,
    });
    if (rlError) throw rlError;
    allowed = data === true;
  } catch (e) {
    console.error(`[embed-listing] rate-limit check failed for ${fn}:`, e);
    const err: any = new Error('Photo fingerprinting is unavailable right now. Please try again.');
    err.status = 503;
    throw err;
  }
  if (!allowed) {
    const err: any = new Error('Too many photo fingerprint requests. Please try again later.');
    err.status = 429;
    throw err;
  }
}

/** Only listing photos the app itself uploaded may be embedded: HTTPS
 *  URLs on Cloudinary's delivery host, in the /image/upload/ form the
 *  app's own uploads produce. Anything else (arbitrary hosts, other
 *  paths) is rejected — Jina must never fetch a caller-chosen URL. */
function assertAllowedImageUrl(imageUrl: string) {
  let parsed: URL;
  try {
    parsed = new URL(imageUrl);
  } catch {
    throw new Error('image_url is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('image_url must be an https URL');
  }
  if (parsed.hostname !== 'res.cloudinary.com') {
    throw new Error('image_url must be a Cloudinary image URL');
  }
  if (!parsed.pathname.includes('/image/upload/')) {
    throw new Error('image_url must be a Cloudinary image URL');
  }
}

/** Embeds one image by URL. The listing photo is a "passage" (the document side). */
async function embedImage(imageUrl: string): Promise<number[]> {
  const apiKey = Deno.env.get('JINA_API_KEY');
  if (!apiKey) throw new Error('JINA_API_KEY is not set');
  const res = await fetch(JINA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: JINA_MODEL,
      task: 'retrieval.passage',
      normalized: true,
      input: [{ image: imageUrl }],
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jina embed failed: ${res.status} ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  const embedding = data?.data?.[0]?.embedding;
  if (!Array.isArray(embedding) || embedding.length !== DIMS) {
    throw new Error('Jina returned no embedding');
  }
  return embedding as number[];
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    // Per-user limit, then per-IP limit (IP hashed, never stored raw).
    await enforceRateLimit(user.id, 'embed-listing', RATE_LIMIT_PER_USER_PER_HOUR);
    const ipUserId = await uuidFromString(`embed-listing:ip:${clientIp(req)}`);
    await enforceRateLimit(ipUserId, 'embed-listing:ip', RATE_LIMIT_PER_IP_PER_HOUR);

    const body = await req.json();
    const productId = String(body.product_id ?? '').trim();
    const imageUrl = String(body.image_url ?? '').trim();
    if (!productId || !imageUrl) throw new Error('product_id and image_url are required');

    // The image must come from the app's own Cloudinary uploads.
    assertAllowedImageUrl(imageUrl);

    // The caller must own the listing, and only a live listing may be
    // embedded — drafts, pending, rejected and sold listings are not
    // searchable, so fingerprinting them would only poison the index.
    const { data: product, error: productError } = await supabase
      .from('products')
      .select('id, seller_id, status')
      .eq('id', productId)
      .maybeSingle();
    if (productError || !product) throw new Error('Listing not found');
    if (product.seller_id !== user.id) throw new Error('Not your listing');
    if (product.status !== 'ACTIVE' && product.status !== 'APPROVED') {
      throw new Error('Only an active listing can be fingerprinted for photo search');
    }

    const embedding = await embedImage(imageUrl);

    const { error: upsertError } = await supabase
      .from('product_image_embeddings')
      .upsert(
        { product_id: productId, image_url: imageUrl, embedding },
        { onConflict: 'product_id' }
      );
    if (upsertError) throw new Error(upsertError.message);

    return json({ success: true });
  } catch (error: any) {
    console.error('embed-listing error:', error);
    return json({ error: error.message }, error?.status ?? 400);
  }
});
