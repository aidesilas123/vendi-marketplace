// src/lib/uploadMedia.ts
//
// Every authenticated upload in the app goes through the upload-media edge
// function — never straight to Cloudinary from the client. The edge
// function owns the upload preset, sniffs the real file type server-side,
// and puts the file in the right folder under a server-generated id, so
// the unsigned preset is never exposed to the browser again.
//
// One exception: signup. The avatar is picked before the account exists,
// so there is no JWT yet and upload-media (which requires one) cannot be
// used there. That page still uploads direct; see its own comment.

import { supabase } from '@/lib/supabase';

const FUNCTIONS_URL = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/upload-media`;

export type UploadMediaInput =
  | File
  | Blob
  | { base64Data: string; mimeType: string };

export interface UploadMediaOptions {
  /** Server-allowlisted subfolder ('avatars' or 'verifications'). Anything
   *  else lands in 'vendi/'. Omit for listing photos, chat media and
   *  voice notes. */
  folder?: string;
  /** Real upload progress (0-100). Uses XHR, because fetch cannot report
   *  upload progress. Omit when no progress UI is needed. */
  onProgress?: (pct: number) => void;
}

function fileToBase64(file: File | Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read that file.'));
    reader.onloadend = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Could not read that file.'));
        return;
      }
      const base64 = reader.result.split(',')[1];
      if (!base64) reject(new Error('Could not read that file.'));
      else resolve(base64);
    };
    reader.readAsDataURL(file);
  });
}

function dataUriToParts(dataUri: string): { base64Data: string; mimeType: string } {
  const [header, base64Data = ''] = dataUri.split(',');
  const mimeType = header.match(/:(.*?);/)?.[1] || 'application/octet-stream';
  return { base64Data, mimeType };
}

/** Upload one file through upload-media; resolves with the public URL. */
export async function uploadMedia(
  input: UploadMediaInput,
  opts: UploadMediaOptions = {}
): Promise<string> {
  let base64Data: string;
  let mimeType: string;
  if (input instanceof Blob) {
    base64Data = await fileToBase64(input);
    mimeType = input.type || 'application/octet-stream';
  } else {
    base64Data = input.base64Data;
    mimeType = input.mimeType;
  }

  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  if (!token) throw new Error('You need to be signed in to upload.');

  const payload = JSON.stringify({
    base64Data,
    mimeType,
    ...(opts.folder ? { folder: opts.folder } : {}),
  });

  let data: any;
  if (opts.onProgress) {
    const onProgress = opts.onProgress;
    data = await new Promise<any>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', FUNCTIONS_URL);
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText);
          if (xhr.status >= 200 && xhr.status < 300) resolve(parsed);
          else reject(new Error(parsed?.error || 'Upload failed. Please try again.'));
        } catch (err) {
          reject(err instanceof Error ? err : new Error('Upload failed. Please try again.'));
        }
      };
      xhr.onerror = () => reject(new Error('Network error during upload.'));
      xhr.send(payload);
    });
  } else {
    const res = await fetch(FUNCTIONS_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: payload,
    });
    data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || 'Upload failed. Please try again.');
  }

  if (!data?.url) throw new Error(data?.error || 'Upload failed. Please try again.');
  return String(data.url);
}

/** Upload one data: URI (the form chat retries keep) through upload-media. */
export async function uploadMediaDataUri(
  dataUri: string,
  opts: UploadMediaOptions = {}
): Promise<string> {
  const { base64Data, mimeType } = dataUriToParts(dataUri);
  if (!base64Data) throw new Error('Could not read that file.');
  return uploadMedia({ base64Data, mimeType }, opts);
}
