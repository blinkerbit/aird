// End-to-end blinks on the device (docs/build-notes/e2ee-built-G.md "Blinks"). Each blink
// is its own space `blink:<id>`: the poster and the audience fixed when it is
// posted. Posting:
//   1. POST /prepare gives the id and whether everyone in the audience has
//      turned encryption on (ready);
//   2. space.ensure() makes the key (epoch 1);
//   3. the text and caption are sealed (fields 'body', 'caption'); a photo is
//      cleaned here (upright, no location, at most 1080 px) and a video's
//      poster frame made small, then both are encrypted with the space's file
//      key (format §7.1) and posted as ciphertext, which the server keeps as is.
// When the space can't be end to end (someone in the audience hasn't turned
// encryption on, or this device has no keys), the blink is posted plain as
// before. Viewing opens the text and decrypts the files here.
//
// Only loaded with the e2ee flag on (the composer checks it first); lib/e2ee
// itself loads on demand through @kit/e2ee/lib.
import { getEngine } from '@engine';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import type { Audience, AudienceInfo, Blink } from '../source/wire';
import { BLINKS_API } from './api';

export const BODY_FIELD = 'body';
export const CAPTION_FIELD = 'caption';
/** The long side of a cleaned photo. */
export const PHOTO_LONG_SIDE = 1080;
/** Encrypt and gather a file this many bytes at a time (a 60 MB video never sits in memory twice). */
const SLICE = 4 * 1024 * 1024;

export interface Prepared {
  readonly id: string;
  readonly space: string;
  readonly ready: boolean;
  readonly waiting: readonly string[];
  readonly audience: Audience;
}

export function prepare(audience: Audience | undefined): Promise<Prepared> {
  return getEngine().http.post<Prepared>(`${BLINKS_API}/prepare`, audience ? { audience } : {});
}

type Space = ReturnType<E2EELib['space']>;

/** What posting end to end needs: the lib, the prepared id, and the space when it is end to end now. */
export interface Sealer {
  readonly lib: E2EELib;
  readonly prepared: Prepared;
  /** null: post plain (with the prepared id and audience). */
  readonly space: Space | null;
}

/** Prepare a blink; its space keyed when everyone can open it. null: this device has no keys (post as before). */
export async function sealerFor(audience: Audience | undefined): Promise<Sealer | null> {
  let lib: E2EELib;
  try {
    lib = await loadE2EE();
  } catch {
    return null;
  }
  if (lib.e2ee.state.value !== 'on') return null;
  const prepared = await prepare(audience);
  if (!prepared.ready) return { lib, prepared, space: null };
  const space = lib.space(prepared.space);
  try {
    return { lib, prepared, space: (await space.ensure()) ? space : null };
  } catch {
    return { lib, prepared, space: null };
  }
}

/** Whether a blink to an audience would be end to end now, and who hasn't turned encryption on. */
export interface Readiness {
  readonly ready: boolean;
  readonly waiting: readonly { readonly username: string; readonly name: string }[];
}

/** For the composer's note before posting; null when this device's keys aren't on (the blink goes as before). */
export async function readinessFor(audience: Audience | undefined): Promise<Readiness | null> {
  let lib: E2EELib;
  try {
    lib = await loadE2EE();
  } catch {
    return null;
  }
  if (lib.e2ee.state.value !== 'on') return null;
  return getEngine().http.post<Readiness>(`${BLINKS_API}/ready`, audience ? { audience } : {});
}

/** A file encrypted with the space's file key, as one Blob of ciphertext. */
export async function encryptBlob(lib: E2EELib, file: Blob, key: CryptoKey): Promise<Blob> {
  const made = lib.encryptFile(file, key);
  const parts: BlobPart[] = [];
  for (let at = 0; at < made.size; at += SLICE) {
    const bytes = await made.slice(at, Math.min(made.size, at + SLICE));
    parts.push(bytes.slice().buffer);
  }
  return new Blob(parts, { type: 'application/octet-stream' });
}

/** A picture's size, or zeros when the browser can't tell. */
async function pictureSize(file: Blob): Promise<{ width: number; height: number }> {
  try {
    const bitmap = await createImageBitmap(file);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size;
  } catch {
    return { width: 0, height: 0 };
  }
}

export interface SealedText {
  readonly id: string;
  readonly text: string;
}

export async function sealText(sealer: Sealer, text: string): Promise<SealedText> {
  return { id: sealer.prepared.id, text: sealer.space ? await sealer.space.seal(BODY_FIELD, text) : text };
}

export interface MediaInput {
  readonly kind: 'photo' | 'video';
  readonly file: Blob;
  readonly caption?: string;
  readonly poster?: Blob;
  readonly duration?: number;
  readonly width?: number;
  readonly height?: number;
}

/** The multipart form for an end-to-end photo or video: everything sealed or encrypted here. */
export async function sealedMediaForm(sealer: Sealer & { space: Space }, input: MediaInput): Promise<FormData> {
  const { lib, space, prepared } = sealer;
  const key = await space.fileKey();
  const epoch = space.epoch;
  const form = new FormData();
  form.append('kind', input.kind);
  form.append('id', prepared.id);
  form.append('e2e', '1');
  form.append('epoch', String(epoch));
  if (input.caption?.trim()) form.append('caption', await space.seal(CAPTION_FIELD, input.caption.trim()));
  if (input.kind === 'photo') {
    // Upright, no location or other metadata, at most 1080 px (docs/e2ee-plan.md, Decisions: Blinks).
    const clean = await lib.cleanPhoto(input.file, PHOTO_LONG_SIDE);
    const size = await pictureSize(clean);
    form.append('mediaType', clean.type || 'image/jpeg');
    if (size.width && size.height) {
      form.append('width', String(size.width));
      form.append('height', String(size.height));
    }
    form.append('file', new File([await encryptBlob(lib, clean, key)], 'photo.e2e', { type: 'application/octet-stream' }));
    return form;
  }
  form.append('mediaType', (input.file.type.split(';')[0] ?? '').trim().toLowerCase() || 'video/mp4');
  if (input.duration !== undefined) form.append('duration', input.duration.toFixed(3));
  if (input.width && input.height) {
    form.append('width', String(input.width));
    form.append('height', String(input.height));
  }
  form.append('file', new File([await encryptBlob(lib, input.file, key)], 'video.e2e', { type: 'application/octet-stream' }));
  if (input.poster) {
    const small = (await lib.makeThumb(input.poster)) ?? (await lib.cleanPhoto(input.poster, 320));
    form.append('poster', new File([await encryptBlob(lib, small, key)], 'poster.e2e', { type: 'application/octet-stream' }));
  }
  return form;
}

/** The composer's own tags with sealed names opened here (locked ones keep the server's words). */
export async function openTagNames(info: AudienceInfo): Promise<AudienceInfo> {
  if (!info.tags.some((tag) => tag.nameSpace)) return info;
  let lib: E2EELib;
  try {
    lib = await loadE2EE();
  } catch {
    return info;
  }
  const tags = await Promise.all(
    info.tags.map(async (tag) => {
      if (!tag.nameSpace || !lib.isSealed(tag.name)) return tag;
      const space = lib.space(tag.nameSpace);
      // A tag sealed before its id was known used 'tag:name' (docs/build-notes/e2ee-built-G.md "Tags").
      for (const field of [tag.nameField ?? `tag:${tag.id}:name`, 'tag:name']) {
        try {
          return { ...tag, name: await space.open(field, tag.name) };
        } catch {
          // the other field, then the lock
        }
      }
      return { ...tag, name: '🔒' };
    }),
  );
  return { ...info, tags };
}

// ── Viewing ──────────────────────────────────────────────────────────────

/** A blink as shown: its text, caption and files opened here when it is end to end. */
export interface OpenedBlink {
  readonly state: 'plain' | 'opening' | 'opened' | 'locked';
  readonly text?: string;
  readonly caption?: string;
  /** An object URL (end to end) or the server's URL (plain). */
  readonly mediaUrl?: string;
  readonly thumbUrl?: string;
}

export function isSealedBlink(blink: Blink): boolean {
  return blink.e2e === true && typeof blink.space === 'string';
}

async function fetchCipher(url: string): Promise<Blob> {
  return getEngine().http.get<Blob>(url, { expect: 'blob', timeoutMs: 0, cache: 'force-cache' });
}

/**
 * Opens an end-to-end blink. URLs it makes are the caller's to revoke (revokeOpened).
 * `withVideo` false skips a video's file (a tile needs only its poster frame).
 */
export async function openBlink(blink: Blink, withVideo = true): Promise<OpenedBlink> {
  const lib = await loadE2EE();
  const space = lib.space(blink.space!);
  const open = async (field: string, value: string | undefined) => (value ? lib.openSafe(space, field, value) : undefined);
  const text = await open(BODY_FIELD, blink.text);
  const caption = await open(CAPTION_FIELD, blink.caption);
  if (blink.kind === 'text') return { state: text === '🔒' ? 'locked' : 'opened', ...(text !== undefined ? { text } : {}) };
  const key = await space.fileKey(blink.epoch);
  const decrypt = async (url: string | undefined, type: string): Promise<string | undefined> => {
    if (!url) return undefined;
    const plain = await lib.decryptBlob(await fetchCipher(url), key, type);
    return URL.createObjectURL(plain);
  };
  const mediaUrl = blink.kind === 'video' && !withVideo ? undefined : await decrypt(blink.mediaUrl, blink.mediaType ?? 'application/octet-stream');
  const thumbUrl = await decrypt(blink.thumbUrl, 'image/webp');
  return {
    state: caption === '🔒' ? 'locked' : 'opened',
    ...(caption !== undefined ? { caption } : {}),
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(thumbUrl ? { thumbUrl } : {}),
  };
}

export function revokeOpened(opened: OpenedBlink | null): void {
  for (const url of [opened?.mediaUrl, opened?.thumbUrl]) if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
}
