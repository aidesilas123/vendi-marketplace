// supabase/functions/upload-media/index.ts
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Base64 payloads larger than this are rejected before Cloudinary is called.
// 16M base64 chars ≈ 12MB decoded — covers the largest upload the app
// sends (a 10MB chat video is ~13.4M base64 chars).
const MAX_BASE64_CHARS = 16 * 1024 * 1024;

// Folders a client may ask for. Anything else lands in 'vendi'. The
// allowlist is server-side: a caller cannot pick an arbitrary folder.
const ALLOWED_FOLDERS = new Set(['avatars', 'verifications']);
const DEFAULT_FOLDER = 'vendi';

/** Per-user rate limit backed by edge_rate_limits. FAIL-CLOSED: a table
 *  error returns 503 and the upload does not proceed. (M10: a limiter
 *  outage must not silently allow unlimited uploads.) */
async function enforceRateLimit(supabase: any, userId: string, fn: string, cap: number, windowMs: number) {
  const since = new Date(Date.now() - windowMs).toISOString();
  let rows: any[] | null = null;
  try {
    const res = await supabase
      .from('edge_rate_limits')
      .select('id')
      .eq('user_id', userId)
      .eq('fn', fn)
      .gte('created_at', since);
    if (res.error) throw res.error;
    rows = res.data;
  } catch (e) {
    console.error(`[rate-limit] ${fn} check failed — failing closed:`, e);
    const err: any = new Error('Uploads are unavailable right now. Please try again.');
    err.status = 503;
    throw err;
  }
  if (rows && rows.length >= cap) {
    const err: any = new Error('Too many uploads. Please try again later.');
    err.status = 429;
    throw err;
  }
  try {
    const { error } = await supabase.from('edge_rate_limits').insert({ user_id: userId, fn });
    if (error) throw error;
  } catch (e) {
    console.error(`[rate-limit] ${fn} log failed — failing closed:`, e);
    const err: any = new Error('Uploads are unavailable right now. Please try again.');
    err.status = 503;
    throw err;
  }
}

// --- Magic-byte sniffing (M7) ---
//
// The client-supplied mimeType is never trusted: the bytes themselves
// decide what the file is. Only real image, video and audio types the app
// uploads are allowed. SVG has no signature here on purpose — it is
// rejected, as is anything else (HTML, scripts, archives, executables).

type SniffedKind = { family: 'image' | 'video' | 'audio'; mime: string };

function startsWith(bytes: Uint8Array, ascii: string): boolean {
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i] ?? 0);
  return out;
}

/** Identify the file from its first bytes. Returns null when the bytes
 *  are not a type the app accepts. */
function sniffMediaType(bytes: Uint8Array): SniffedKind | null {
  if (bytes.length < 12) return null;

  // Images
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return { family: 'image', mime: 'image/jpeg' };
  }
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
    bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
  ) {
    return { family: 'image', mime: 'image/png' };
  }
  if (startsWith(bytes, 'GIF87a') || startsWith(bytes, 'GIF89a')) {
    return { family: 'image', mime: 'image/gif' };
  }
  if (startsWith(bytes, 'RIFF') && asciiAt(bytes, 8, 4) === 'WEBP') {
    return { family: 'image', mime: 'image/webp' };
  }

  // WebM (EBML): video or audio — Cloudinary stores both as 'video'.
  if (bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) {
    return { family: 'video', mime: 'video/webm' };
  }

  // MP4 / MOV / M4A: 'ftyp' box at offset 4. The brand at offset 8 tells
  // audio (M4A) apart from video.
  if (asciiAt(bytes, 4, 4) === 'ftyp') {
    const brand = asciiAt(bytes, 8, 4).trim();
    if (brand === 'M4A' || brand === 'm4a') {
      return { family: 'audio', mime: 'audio/mp4' };
    }
    return { family: 'video', mime: 'video/mp4' };
  }

  // Audio
  if (startsWith(bytes, 'OggS')) {
    return { family: 'audio', mime: 'audio/ogg' };
  }
  if (startsWith(bytes, 'RIFF') && asciiAt(bytes, 8, 4) === 'WAVE') {
    return { family: 'audio', mime: 'audio/wav' };
  }
  if (
    startsWith(bytes, 'ID3') ||
    (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0)
  ) {
    return { family: 'audio', mime: 'audio/mpeg' };
  }

  return null;
}

/** Decode base64 to bytes. Throws when the string is not valid base64. */
function decodeBase64(base64: string): { bytes: Uint8Array; clean: string } {
  const clean = base64.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new Error('Upload data is not valid base64.');
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, clean };
}

function randomPublicId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // C5: this function used to be completely unauthenticated — anyone
    // could upload arbitrary files to Vendi's Cloudinary account. A valid
    // user JWT is required now, in code.
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Missing Authorization header');
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new Error('Unauthorized access');

    const { base64Data, mimeType, folder } = await req.json();

    if (!base64Data) {
      throw new Error("No media data provided.");
    }
    if (String(base64Data).length > MAX_BASE64_CHARS) {
      throw new Error('Media is too large (max ~12MB).');
    }

    // The claimed MIME is only a coarse gate — SVG and anything that is
    // not image/video/audio is rejected here, and the bytes decide the
    // real type below. A claim of image/svg+xml never reaches the sniffer.
    const claimed = String(mimeType ?? '');
    if (
      claimed &&
      !claimed.startsWith('image/') &&
      !claimed.startsWith('video/') &&
      !claimed.startsWith('audio/')
    ) {
      throw new Error('Only image, video and audio uploads are allowed.');
    }

    // Decode first: invalid base64 is rejected before anything else, and
    // the sniff runs on the real bytes, not on the client's claim.
    let bytes: Uint8Array;
    let cleanBase64: string;
    try {
      ({ bytes, clean: cleanBase64 } = decodeBase64(String(base64Data)));
    } catch {
      throw new Error('Upload data is not valid base64.');
    }
    const sniffed = sniffMediaType(bytes);
    if (!sniffed) {
      throw new Error('That file type is not allowed. Only photos, videos and voice notes can be uploaded.');
    }
    // Cloudinary stores audio under the 'video' resource type.
    const resourceType = sniffed.family === 'image' ? 'image' : 'video';

    // 60 uploads per user per hour. Chat photos, videos and voice notes
    // all route through here now, so the old 20/hour cap would block
    // normal chatting.
    await enforceRateLimit(supabase, user.id, 'upload-media', 60, 60 * 60 * 1000);

    // Pull secure keys from Supabase Environment Secrets. The upload preset
    // MUST come from env — there is no hardcoded fallback anymore. If it is
    // unset, fail closed instead of uploading under a public preset.
    const cloudName = Deno.env.get("CLOUDINARY_CLOUD_NAME");
    const uploadPreset = Deno.env.get("CLOUDINARY_UPLOAD_PRESET");
    if (!cloudName || !uploadPreset) {
      console.error('[upload-media] CLOUDINARY_CLOUD_NAME or CLOUDINARY_UPLOAD_PRESET is not set');
      throw new Error('Upload is not configured. Please try again later.');
    }

    // Folder + public_id are set server-side: uploads land in 'vendi/'
    // (or an allowlisted subfolder) under a random id the client cannot
    // choose, so a caller cannot overwrite or squat another file's path.
    const targetFolder = typeof folder === 'string' && ALLOWED_FOLDERS.has(folder) ? folder : DEFAULT_FOLDER;
    const publicId = randomPublicId();

    const dataUri = `data:${sniffed.mime};base64,${cleanBase64}`;
    const formData = new FormData();
    formData.append('file', dataUri);
    formData.append('upload_preset', uploadPreset);
    formData.append('resource_type', resourceType);
    formData.append('folder', targetFolder);
    formData.append('public_id', publicId);

    // Direct, secure server-to-server upload
    const uploadRes = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/${resourceType}/upload`, {
      method: 'POST',
      body: formData
    });

    const uploadData = await uploadRes.json();

    if (!uploadRes.ok) {
      throw new Error(uploadData.error?.message || "Cloudinary upload failed");
    }

    // The uploader is recorded with the upload, so abuse is traceable.
    console.log(`[upload-media] user=${user.id} type=${sniffed.mime} folder=${targetFolder} url=${uploadData.secure_url}`);

    // Return the secure URL back to the Android phone
    return new Response(
      JSON.stringify({ success: true, url: uploadData.secure_url, user_id: user.id }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error: any) {
    return new Response(
      JSON.stringify({ error: error.message }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: error?.status ?? 400 }
    );
  }
});
