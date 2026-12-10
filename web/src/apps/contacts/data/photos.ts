// Contact photos: resized in the browser (a centred square, at most 512 px,
// JPEG), uploaded as a blob and set as the card's photo. Shown through the
// engine's download, kept as object URLs so a photo loads once per visit.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { newKey, photoOf, ranked, type Card, type Media } from '../model/card';

export const PHOTO_MAX = 512;
/** Larger files are refused before reading them. */
export const PHOTO_FILE_LIMIT = 20_000_000;

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The photo could not be encoded.'))), type, quality);
  });
}

/** A centred square of the image, at most PHOTO_MAX pixels, as JPEG. Without canvas support the file is used as it is. */
export async function resizePhoto(file: Blob): Promise<Blob> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const size = Math.max(1, Math.min(PHOTO_MAX, side));
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) return file;
    context.fillStyle = 'white';
    context.fillRect(0, 0, size, size);
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
    return await canvasBlob(canvas, 'image/jpeg', 0.88);
  } finally {
    bitmap.close();
  }
}

/** Upload a photo; resolves with the patch that makes it the card's photo. */
export async function uploadPhoto(account: string, card: Card | null, file: Blob): Promise<Record<string, unknown>> {
  const small = await resizePhoto(file);
  const uploaded = await getEngine().upload(account, small);
  const media: Media & { '@type': string } = { '@type': 'Media', kind: 'photo', blobId: uploaded.blobId, mediaType: small.type || 'image/jpeg' };
  const current = card ? ranked(card.media).find(([, item]) => (item.kind ?? 'photo') === 'photo') : undefined;
  if (current) return { [`media/${current[0]}`]: media };
  if (card?.media) return { [`media/${newKey('m', card.media)}`]: media };
  return { media: { m1: media } };
}

/** The patch that removes the card's photo. */
export function removePhotoPatch(card: Card): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, item] of ranked(card.media)) if ((item.kind ?? 'photo') === 'photo') patch[`media/${key}`] = null;
  return patch;
}

const MAX_CACHED = 300;
const cache = new Map<string, Promise<string>>();

function cacheKey(account: string, media: Media): string {
  return `${account}/${media.blobId ?? media.uri ?? ''}`;
}

async function loadPhoto(account: string, media: Media): Promise<string> {
  if (!media.blobId) return media.uri ?? '';
  const type = media.mediaType ?? 'image/jpeg';
  const blob = await getEngine().download(account, media.blobId, 'photo', type);
  return URL.createObjectURL(new Blob([blob], { type }));
}

/** An object URL (or the card's own https/data URL) for a photo; cached. */
export function photoUrl(account: string, media: Media): Promise<string> {
  const key = cacheKey(account, media);
  let found = cache.get(key);
  if (!found) {
    found = loadPhoto(account, media);
    found.catch(() => cache.delete(key));
    cache.set(key, found);
    if (cache.size > MAX_CACHED) {
      const [oldest] = cache.keys();
      const dropped = oldest === undefined ? undefined : cache.get(oldest);
      if (oldest !== undefined) cache.delete(oldest);
      void dropped?.then((url) => url.startsWith('blob:') && URL.revokeObjectURL(url));
    }
  }
  return found;
}

/** The URL to show a card's photo with, once loaded; null without a photo or while loading. */
export function usePhoto(account: string | null, card: Card | null | undefined): string | null {
  const media = card ? photoOf(card) : null;
  const key = account && media ? cacheKey(account, media) : '';
  const [url, setUrl] = useState<{ key: string; url: string } | null>(null);
  useEffect(() => {
    if (!account || !media || !key) return undefined;
    let live = true;
    photoUrl(account, media)
      .then((found) => live && setUrl({ key, url: found }))
      .catch(() => live && setUrl(null));
    return () => {
      live = false;
    };
  }, [key]);
  return url && url.key === key ? url.url : null;
}
