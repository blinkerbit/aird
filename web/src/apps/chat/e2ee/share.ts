// A read-only copy of your own email or event for an end-to-end chat
// (docs/build-notes/e2ee-built-G.md "Read-only copies", docs/build-notes/e2ee-built-D.md "Refs"). The
// section's snapshot is sealed to the chat's key under the field
// share:<kind>:<name>, with, plain beside it, only what the server needs: a
// mail's attachment sizes (`files: [{size}]`) and an event's start and
// movedFrom (times are no secret). Copied attachments go up as file objects
// (format §7) under the chat's file key at the snapshot's epoch, which is how
// kit/ref openSharedFile opens them. Files (kind 'file') stay as they are:
// the server copies nothing, the share only points at the file.
import { chatSpaceOf, loadLib } from './lib';

/** The field a share's snapshot is sealed under (aird/next/refs/sealed.py share_field). */
export const shareField = (kind: string, name: string): string => `share:${kind}:${name}`;

/** A copied attachment as POST /api/refs/shares takes it: its position in the snapshot, base64 bytes. */
export interface InlineFile {
  readonly index: number;
  readonly data: string;
}

export interface SealedShare {
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly files?: readonly InlineFile[];
}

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
function plainParts(kind: string, snapshot: Readonly<Record<string, unknown>>): Record<string, unknown> {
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

/** Seal a section's snapshot (and the attachments it copies) for the chat `conversationId`. */
export async function sealShare(conversationId: string, token: { readonly kind: string; readonly name: string }, snapshot: unknown, files?: readonly unknown[]): Promise<SealedShare> {
  const space = await chatSpaceOf(conversationId);
  const plain = (typeof snapshot === 'object' && snapshot !== null ? snapshot : {}) as Readonly<Record<string, unknown>>;
  const sealed = await space.sealJSON(shareField(token.kind, token.name), plain);
  const out: SealedShare = { snapshot: { e2e: sealed, ...plainParts(token.kind, plain) } };
  const copies = (files ?? []).filter(isInline);
  if (!copies.length) return out;
  const lib = await loadLib();
  const container = await space.fileKey(epochOf(sealed));
  const sealedFiles: InlineFile[] = [];
  for (const copy of copies) {
    const object = lib.encryptFile(new Blob([fromBase64(copy.data)]), container);
    sealedFiles.push({ index: copy.index, data: toBase64(await object.slice(0, object.size)) });
  }
  return { ...out, files: sealedFiles };
}
