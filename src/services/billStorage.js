import { supabase } from '../supabase';

const BILLS_BUCKET = 'bills';
const URL_TTL_SECONDS = 60 * 60;

export function getBillObjectPath(reference) {
  if (typeof reference !== 'string' || !reference) return null;
  if (!/^https?:\/\//i.test(reference)) return reference;

  try {
    const pathname = new URL(reference).pathname;
    const match = pathname.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/bills\/(.+)$/i);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

export async function getBillPreviewUrl(reference) {
  const path = getBillObjectPath(reference);
  if (!path) return reference;

  const bucket = supabase.storage.from(BILLS_BUCKET);
  const { data: publicData } = bucket.getPublicUrl(path);
  if (publicData?.publicUrl) {
    try {
      const response = await fetch(publicData.publicUrl, { method: 'HEAD' });
      if (response.ok) return publicData.publicUrl;
    } catch {
      // A private bucket or a transient HEAD failure falls back to a signed URL.
    }
  }

  const { data, error } = await bucket.createSignedUrl(path, URL_TTL_SECONDS);
  if (error) {
    // Preserve old full-URL records when their Storage object cannot be resolved.
    if (/^https?:\/\//i.test(reference)) return reference;
    throw error;
  }
  return data.signedUrl;
}
