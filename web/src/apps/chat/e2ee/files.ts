// Attachments of end-to-end chats (docs/e2ee-format.md §7, docs/build-notes/e2ee-built-D.md).
//
// Sending: each file becomes an encrypted object (lib/e2ee encryptFile, under
// the chat space's container key) with a random name '<id>.e2e'; pictures get
// a small encrypted thumbnail made here. The message's sealed payload lists
// them as files:[{id, name, type, size, key, thumb?, thumbKey?}]; `key` is the
// object's own file key, so the object opens with it alone (a forward to
// another end-to-end chat carries the same key and the same object).
//
// Reading: the server serves the object as it is, with Range (format §7.2).
// Pictures are opened whole into a blob: URL here, up to a size limit; voice
// and video play through the service worker's stream (lib/e2ee openStream),
// or whole without one; bigger files are downloaded, opened and saved.
import type { DecipherRead, OpenStream } from '@lib/e2ee';
import type { Attachment } from '../data/types';
import { getEngine } from '@engine';
import { fileUrl } from '../data/api';
import { chatSpaceOf, loadLib } from './lib';
import type { SealedFile } from './state';

/** Largest file sent from this device (encrypted slice by slice as it goes up). */
export const MAX_SEND_BYTES = 20 * 1024 * 1024 * 1024;
/** Largest picture opened inline; larger ones show as files. */
export const MAX_PICTURE_BYTES = 40 * 1024 * 1024;
/** Largest voice note or video opened whole to play here (without the service worker's stream). */
export const MAX_MEDIA_BYTES = 200 * 1024 * 1024;
/** Largest file opened whole in the page (a download streams instead). */
export const MAX_OPEN_BYTES = 1024 * 1024 * 1024;
/** Pictures at least this big get a thumbnail. */
const THUMB_FROM_BYTES = 512 * 1024;
const PART = 4 * 1024 * 1024;

export class FileTooBig extends Error {
  constructor(readonly limit: number) {
    super('file too big');
    this.name = 'FileTooBig';
  }
}

function toB64u(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function fromB64u(text: string): Uint8Array<ArrayBuffer> {
  const plain = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
  const out = new Uint8Array(plain.length);
  for (let i = 0; i < plain.length; i++) out[i] = plain.charCodeAt(i);
  return out;
}

const randomId = (): string => toB64u(crypto.getRandomValues(new Uint8Array(16)));
export const objectName = (id: string): string => `${id}.e2e`;

/** An encrypted object to upload: its bytes are made slice by slice (the same range always gives the same bytes). */
export interface SealedObject {
  /** '<id>.e2e'. */
  readonly name: string;
  /** What the transfer list calls it (the file's real name). */
  readonly label: string;
  readonly size: number;
  slice(start: number, end: number): Promise<Uint8Array>;
}

/** One file ready to upload. */
export interface SealedUpload {
  readonly entry: SealedFile;
  /** The objects to upload: the file, then its thumbnail when it has one. */
  readonly objects: readonly SealedObject[];
}

/** An object whole, as a File for a one-request upload. */
export async function objectFile(object: SealedObject): Promise<File> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let at = 0; at < object.size; at += PART) parts.push((await object.slice(at, Math.min(object.size, at + PART))) as Uint8Array<ArrayBuffer>);
  return new File(parts, object.name, { type: 'application/octet-stream' });
}

async function encryptOne(source: Blob, container: CryptoKey, label: string): Promise<{ object: SealedObject; id: string; key: string }> {
  const lib = await loadLib();
  const sealed = lib.encryptFile(source, container);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', await sealed.fileKey));
  const key = toB64u(raw);
  raw.fill(0);
  const id = randomId();
  return { id, key, object: { name: objectName(id), label, size: sealed.size, slice: (start, end) => sealed.slice(start, end) } };
}

/** Encrypt a file for a conversation (its newest epoch), with a thumbnail for bigger pictures when `thumbs`. */
export async function sealFile(conversationId: string, file: Blob, meta: { name: string; type: string; voice?: boolean }, thumbs = true): Promise<SealedUpload> {
  if (file.size > MAX_SEND_BYTES) throw new FileTooBig(MAX_SEND_BYTES);
  const space = await chatSpaceOf(conversationId);
  const container = await space.fileKey();
  const main = await encryptOne(file, container, meta.name);
  const objects: SealedObject[] = [main.object];
  let thumb: { id: string; key: string } | null = null;
  if (thumbs && meta.type.startsWith('image/') && file.size >= THUMB_FROM_BYTES) {
    const lib = await loadLib();
    const small = await lib.makeThumb(file).catch(() => null);
    if (small) {
      const made = await encryptOne(small, container, meta.name);
      objects.push(made.object);
      thumb = { id: made.id, key: made.key };
    }
  }
  const entry: SealedFile = {
    id: main.id,
    name: meta.name,
    type: meta.type || 'application/octet-stream',
    size: file.size,
    key: main.key,
    ...(thumb ? { thumb: thumb.id, thumbKey: thumb.key } : {}),
    ...(meta.voice ? { voice: true } : {}),
  };
  return { entry, objects };
}

/** Where the server keeps object `id` among a message's attachments (its index), or -1. */
export function indexOfObject(attachments: readonly Attachment[], id: string): number {
  const name = objectName(id);
  return attachments.findIndex((a) => a.original_name === name);
}

export async function importFileKey(key: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', fromB64u(key), { name: 'AES-GCM' }, false, ['decrypt']);
}

async function fetchCipher(url: string): Promise<Uint8Array> {
  const blob = await getEngine().http.get<Blob>(url, { expect: 'blob', timeoutMs: 0 });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Open a whole object with its file key (every segment checked; a cut or changed object fails). */
export async function openObject(cipher: Uint8Array, key: string, type: string): Promise<Blob> {
  const lib = await loadLib();
  return lib.decipherBlob(cipher, await importFileKey(key), type);
}

/** The object's URL on the server (served as it is, with Range). */
export function objectUrl(conversationId: string, messageId: string, index: number): string {
  return fileUrl(conversationId, messageId, index, true);
}

/** Fetch and open an object, refusing past `limit` plaintext bytes. */
export async function openFile(conversationId: string, messageId: string, index: number, file: SealedFile, limit: number, which: 'file' | 'thumb' = 'file'): Promise<Blob> {
  if (which === 'file' && file.size > limit) throw new FileTooBig(limit);
  const key = which === 'thumb' ? (file.thumbKey ?? '') : file.key;
  const cipher = await fetchCipher(objectUrl(conversationId, messageId, index));
  return openObject(cipher, key, which === 'thumb' ? 'image/webp' : file.type);
}

/**
 * Plaintext bytes [start, end] of a file of `plainSize` bytes, from ciphertext
 * ranges (the transfer engine's DecipherRead, lib/e2ee decipher); every
 * segment is checked.
 */
export function decipher(key: string, plainSize: number): DecipherRead {
  let reader: Promise<DecipherRead> | null = null;
  return async (start, end, fetchCipher) => {
    reader ??= Promise.all([loadLib(), importFileKey(key)]).then(([lib, fileKey]) => lib.decipher(fileKey, plainSize));
    const read = await reader.catch((error: unknown) => {
      reader = null;
      throw error;
    });
    return read(start, end, fetchCipher);
  };
}

/** Save a file under its real name: downloaded and decrypted part by part (any size), in the transfer list. */
export async function saveFile(conversationId: string, messageId: string, index: number, file: SealedFile): Promise<void> {
  const lib = await loadLib();
  const { loadTransfers } = await import('@lib/legacy/transfers');
  const engine = await loadTransfers();
  const result = await engine.downloadDecrypted({
    url: objectUrl(conversationId, messageId, index),
    plainSize: file.size,
    segment: lib.SEG,
    name: file.name || 'file',
    read: decipher(file.key, file.size),
  });
  if (result.outcome === 'failed') throw new Error('download failed');
}

async function headerOf(url: string, bytes: number): Promise<Uint8Array> {
  try {
    const answer = await getEngine().http.get<Blob>(url, { expect: 'blob', headers: { Range: `bytes=0-${bytes - 1}` } });
    return new Uint8Array(await answer.arrayBuffer()).slice(0, bytes);
  } catch {
    // openStream opens it whole without a header.
    return new Uint8Array(0);
  }
}

/**
 * A src for a voice note or video (message `messageId`, attachment `index`):
 * streamed by the service worker's /__e2ee/ route (lib/e2ee openStream), or
 * opened whole into a blob: URL up to MAX_MEDIA_BYTES without one.
 */
export async function playFile(conversationId: string, messageId: string, index: number, file: SealedFile): Promise<OpenStream> {
  const lib = await loadLib();
  const url = objectUrl(conversationId, messageId, index);
  const header = await headerOf(url, lib.HEADER_BYTES);
  let segment = lib.SEG;
  try {
    segment = lib.parseHeader(header).segmentSize;
  } catch {
    // A short or bad header: openStream falls back to opening it whole, which checks it.
  }
  return lib.openStream({
    url,
    cipherSize: lib.cipherSizeOf(file.size, segment),
    plainSize: file.size,
    type: file.type,
    header,
    fileKey: await importFileKey(file.key),
    fallback: () => openFile(conversationId, messageId, index, file, MAX_MEDIA_BYTES),
  });
}

/** An end-to-end group's photo: an object under the container key of the epoch in its URL. */
export async function openPhoto(conversationId: string, url: string): Promise<string> {
  const epoch = Number(new URL(url, location.origin).searchParams.get('e') ?? '0');
  const space = await chatSpaceOf(conversationId);
  const container = await space.fileKey(epoch);
  const lib = await loadLib();
  const cipher = await fetchCipher(url);
  const blob = await lib.decryptBlob(new Blob([cipher as Uint8Array<ArrayBuffer>]), container, 'image/webp');
  return URL.createObjectURL(blob);
}

/** Seal a group photo: cleaned here (upright, no metadata), then encrypted under the newest epoch. */
export async function sealPhoto(conversationId: string, photo: Blob): Promise<{ object: File; epoch: number }> {
  const lib = await loadLib();
  const space = await chatSpaceOf(conversationId);
  const clean = await lib.cleanPhoto(photo, 512);
  const container = await space.fileKey();
  const epoch = space.epoch;
  const sealed = lib.encryptFile(clean, container);
  const bytes = await sealed.slice(0, sealed.size);
  return { object: new File([bytes as Uint8Array<ArrayBuffer>], 'photo.e2e', { type: 'application/octet-stream' }), epoch };
}
