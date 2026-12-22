// What the guest page asks the server: the link's listing and ranges of its
// ciphertext objects. Signed out; nothing here carries a key.
import { createHttp, isEngineError, isTransient, readXsrfCookie, type Http } from '@engine/guest';
import type { FetchCipher } from './crypt';

let client: Http | null = null;

function http(): Http {
  client ??= createHttp({ xsrf: readXsrfCookie });
  return client;
}

/** Tests hand in their own client. */
export function setHttp(next: Http | null): void {
  client = next;
}

export interface ListedObject {
  readonly id: string;
  /** Ciphertext bytes. */
  readonly size: number;
}

export interface Listing {
  readonly objects: readonly ListedObject[];
  /** Whole-folder links only: the sealed folder list. */
  readonly manifest: unknown;
}

/** Why the link's files can't be listed. */
export type Ended = 'expired' | 'revoked' | 'missing' | 'busy' | 'failed';

export function endedBy(error: unknown): Ended {
  if (!isEngineError(error)) return 'failed';
  if (error.status === 410) return error.reason === 'revoked' ? 'revoked' : 'expired';
  if (error.status === 404) return 'missing';
  if (error.status === 429) return 'busy';
  return 'failed';
}

const enc = encodeURIComponent;

export async function listing(shareId: string): Promise<Listing> {
  const body = await http().get<{ objects?: unknown; manifest?: { manifest?: unknown } | null }>(`/api/public/vault/${enc(shareId)}`);
  const objects = Array.isArray(body.objects)
    ? (body.objects as unknown[]).flatMap((item) => {
        const value = item as { id?: unknown; size?: unknown };
        return typeof value.id === 'string' && typeof value.size === 'number' ? [{ id: value.id, size: value.size }] : [];
      })
    : [];
  return { objects, manifest: body.manifest?.manifest ?? null };
}

const RETRIES = 2;

/** One fetcher per object: readers cache the object's header by this function. */
export function cipherFetcher(shareId: string, objectId: string): FetchCipher {
  const url = `/api/public/vault/${enc(shareId)}/o/${enc(objectId)}`;
  return async (a, b) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const blob = await http().get<Blob>(url, { headers: { Range: `bytes=${a}-${b}` }, expect: 'blob', timeoutMs: 0 });
        return new Uint8Array(await blob.arrayBuffer());
      } catch (error) {
        if (attempt >= RETRIES || !isEngineError(error) || !isTransient(error.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }
  };
}
