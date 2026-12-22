// A read-only copy ("Let people here see it?") for a place that is end to end
// (docs/build-notes/e2ee-built-G.md "Wave 3", the same format as apps/chat/e2ee/share.ts):
// the section's snapshot is sealed to the place's key under the field
// share:<kind>:<name>, as `{e2e, files?, start?, movedFrom?}` with, plain
// beside it, only what the server keeps (a mail's attachment sizes, an
// event's start and movedFrom). Copied attachments go up as file objects
// (format §7) under the place's file key at the snapshot's epoch, which is how
// openSharedFile opens them. A file's share (kind 'file') only points at the
// file, so it stays as it is.
//
// lib/e2ee is used only when this page already loaded it (the host does, with
// the e2ee flag on). Without it every copy goes as before. A plain copy the
// server refuses (422 plain_rejected: the place turned end to end) is sealed
// and sent once more; a copy for an end-to-end place is never sent plain.
import type { RefPlace, RefToken } from '@contracts/refs';
import { shareRef } from '@lib/refs/api';
import { loadE2EE, startedE2EE, type E2EELib } from '../e2ee/lib';

/** Place kinds whose content is sealed in a space (aird/next/refs/sealed.py PLACE_SPACES). */
const PLACE_SPACES: Readonly<Record<string, string>> = {
  'chat.conversation': 'chat',
  'lists.list': 'list',
  'polls.poll': 'poll',
  'meet.room': 'meet',
};

/** The field a share's snapshot is sealed under (aird/next/refs/sealed.py share_field). */
export const shareField = (kind: string, name: string): string => `share:${kind}:${name}`;

/** The space a place's content is sealed in, or null (a mail, an event, a line without its list). */
export function placeSpace(place: Pick<RefPlace, 'kind' | 'id' | 'space'>): string | null {
  if (place.space) return place.space;
  const kind = PLACE_SPACES[place.kind];
  const id = place.kind === 'chat.conversation' ? place.id.split('/')[0] : place.id;
  return kind && id ? `${kind}:${id}` : null;
}

interface InlineFile {
  readonly index: number;
  readonly data: string;
}

export interface ShareBody {
  readonly snapshot: unknown;
  readonly files?: readonly unknown[];
}

type Snapshot = Readonly<Record<string, unknown>>;

function isInline(value: unknown): value is InlineFile {
  const item = value as Partial<InlineFile> | null;
  return !!item && typeof item === 'object' && Number.isInteger(item.index) && typeof item.data === 'string';
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const plain = atob(text);
  const out = new Uint8Array(plain.length);
  for (let i = 0; i < plain.length; i++) out[i] = plain.charCodeAt(i);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let text = '';
  for (let at = 0; at < bytes.length; at += CHUNK) text += String.fromCharCode(...bytes.subarray(at, at + CHUNK));
  return btoa(text);
}

/** What stays plain beside the sealed snapshot (the server's clean_sealed_snapshot keeps only these). */
function plainParts(kind: string, snapshot: Snapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (kind === 'mail' && Array.isArray(snapshot['attachments'])) {
    out['files'] = (snapshot['attachments'] as unknown[]).map((item) => {
      const size = (item as { size?: unknown } | null)?.size;
      return { size: typeof size === 'number' && size >= 0 ? size : 0 };
    });
  }
  if (kind === 'event') {
    for (const key of ['start', 'movedFrom']) if (typeof snapshot[key] === 'string') out[key] = snapshot[key];
  }
  return out;
}

/** The epoch a sealed field was made in (`e2e1.<e>.…`). */
const epochOf = (sealed: string): number => Number(sealed.split('.')[1]);

/** The snapshot sealed to `spaceId`, and the attachments it copies encrypted under its file key. */
export async function sealShareFor(lib: E2EELib, spaceId: string, token: RefToken, snapshot: unknown, files?: readonly unknown[]): Promise<ShareBody> {
  const space = lib.space(spaceId);
  const plain: Snapshot = typeof snapshot === 'object' && snapshot !== null ? (snapshot as Snapshot) : {};
  const sealed = await space.sealJSON(shareField(token.kind, token.name), plain);
  const out = { snapshot: { e2e: sealed, ...plainParts(token.kind, plain) } };
  const copies = (files ?? []).filter(isInline);
  if (!copies.length) return out;
  const container = await space.fileKey(epochOf(sealed));
  const sealedFiles: InlineFile[] = [];
  for (const copy of copies) {
    const object = lib.encryptFile(new Blob([fromBase64(copy.data)]), container);
    sealedFiles.push({ index: copy.index, data: toBase64(await object.slice(0, object.size)) });
  }
  return { ...out, files: sealedFiles };
}

/** lib/e2ee when this page started it and it's configured (the e2ee flag is on), else null. */
async function startedLib(): Promise<E2EELib | null> {
  const started = startedE2EE();
  if (!started) return null;
  try {
    const lib = await started;
    return lib.e2ee.state.value === 'disabled' ? null : lib;
  } catch {
    return null;
  }
}

/** Whether `spaceId` is end to end now, as far as the server says (unknown counts as no: it refuses a plain copy anyway). */
async function isE2E(lib: E2EELib, spaceId: string): Promise<boolean> {
  const space = lib.space(spaceId);
  try {
    await space.refresh();
  } catch {
    return false;
  }
  return space.status.value.e2e;
}

/** The server refused a plain copy: the place is end to end (422 plain_rejected). */
function refusedPlain(error: unknown): boolean {
  const e = error as { status?: unknown; reason?: unknown } | null;
  return e?.status === 422 && e.reason === 'plain_rejected';
}

/** POST /api/refs/shares for `place`: sealed when the place is end to end. */
export async function shareForPlace(place: RefPlace, token: RefToken, snapshot: unknown, files?: readonly unknown[]): Promise<void> {
  const where = { kind: place.kind, id: place.id };
  const plain: ShareBody = { snapshot, ...(files ? { files } : {}) };
  const spaceId = token.kind === 'file' ? null : placeSpace(place);
  const lib = spaceId ? await startedLib() : null;
  if (spaceId && lib && (await isE2E(lib, spaceId))) {
    await shareRef({ token, place: where, ...(await sealShareFor(lib, spaceId, token, snapshot, files)) });
    return;
  }
  try {
    await shareRef({ token, place: where, ...plain });
  } catch (error) {
    // It turned end to end since (or this page hadn't loaded the keys yet): seal it and try once more.
    if (!spaceId || !refusedPlain(error)) throw error;
    const keys = lib ?? (await loadE2EE());
    await shareRef({ token, place: where, ...(await sealShareFor(keys, spaceId, token, snapshot, files)) });
  }
}
