import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import path from 'path';

const supabaseUrl = process.env.SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'vantage-media';

if (!supabaseUrl || !serviceRoleKey) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for media storage.');
}

// This client must remain server-side. Never expose the service-role key to browser code.
const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const MIME_EXT = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

export async function uploadMedia(file, folder = 'uploads') {
  if (!file?.buffer || !MIME_EXT.has(file.mimetype)) {
    throw Object.assign(new Error('Only JPEG, PNG, WebP, and GIF images are allowed.'), { status: 400 });
  }
  const extension = MIME_EXT.get(file.mimetype);
  const objectKey = `${folder}/${Date.now()}-${crypto.randomBytes(12).toString('hex')}${extension}`;
  const { error } = await supabase.storage.from(bucket).upload(objectKey, file.buffer, {
    contentType: file.mimetype,
    cacheControl: '3600',
    upsert: false,
  });
  if (error) throw new Error(`Supabase Storage upload failed: ${error.message}`);
  return objectKey;
}

export async function createMediaUrl(objectKey, expiresIn = 60 * 60 * 24 * 7) {
  if (!objectKey) return '';
  if (/^https?:\/\//i.test(objectKey)) return objectKey;
  const { data, error } = await supabase.storage.from(bucket).createSignedUrl(objectKey, expiresIn);
  if (error) throw new Error(`Could not create media URL: ${error.message}`);
  return data.signedUrl;
}

export async function deleteMedia(objectKey) {
  if (!objectKey || /^https?:\/\//i.test(objectKey)) return;
  const { error } = await supabase.storage.from(bucket).remove([objectKey]);
  if (error) throw new Error(`Supabase Storage delete failed: ${error.message}`);
}

export function mediaObjectKey(value) {
  if (!value || typeof value !== 'string') return null;
  return value.startsWith('/') ? null : path.posix.normalize(value).replace(/^\.\//, '');
}
