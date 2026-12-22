// Opening a sealed notification on the page (format §8), with the same checks
// the service worker makes (aird/static/js/sw-e2ee-push.js): the payload's
// shape first, then the AES-GCM open, then string title and body cut to
// 256 and 2048 characters, and a url only when it is a path on this site.
// The two must agree, so a notification reads the same in the list and on
// the lock screen.
import { FormatError, fromB64u } from '../crypto/bytes';
import { IV_BYTES } from '../crypto/aead';
import type { SealedPush } from '../types';
import { openPushText, type PushText } from './sealed';

export type { PushText } from './sealed';

const SPACE_RE = /^[a-z][a-z0-9]{0,15}:[^\s]{1,400}$/;
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const TAG_BYTES = 16;
const MAX_CT_CHARS = 4096;
const MAX_EPOCH = 999_999_999;
export const PUSH_TITLE_MAX = 256;
export const PUSH_BODY_MAX = 2048;

function bytesOf(text: string): number {
  try {
    return fromB64u(text).length;
  } catch {
    return -1;
  }
}

/** The epoch of a sealed push for `spaceId`; a FormatError when it isn't one. */
export function checkedPushEpoch(sealed: SealedPush, spaceId: string): number {
  const { v, space, e, iv, ct } = (sealed ?? {}) as Partial<Record<keyof SealedPush, unknown>>;
  if (v !== 1 || typeof space !== 'string' || !SPACE_RE.test(space) || space !== spaceId) throw new FormatError('not a sealed push for this space');
  if (typeof e !== 'number' || !Number.isInteger(e) || e < 1 || e > MAX_EPOCH) throw new FormatError('sealed push: bad epoch');
  if (typeof iv !== 'string' || typeof ct !== 'string' || !B64U_RE.test(iv) || !B64U_RE.test(ct) || ct.length > MAX_CT_CHARS) throw new FormatError('sealed push: bad iv or ct');
  if (bytesOf(iv) !== IV_BYTES || bytesOf(ct) < TAG_BYTES) throw new FormatError('sealed push: bad iv or ct');
  return e;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A path on this site ('/…', not '//…' or '/\…'), or ''. */
export function sitePath(value: unknown): string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') ? value : '';
}

/** Open and check the text (OpenError when it was changed or sealed for another space or epoch). */
export async function openPushChecked(key: CryptoKey, sealed: SealedPush): Promise<PushText> {
  const value = (await openPushText(key, sealed)) as unknown;
  const { title, body, url } = (value && typeof value === 'object' ? value : {}) as Partial<Record<keyof PushText, unknown>>;
  if (typeof title !== 'string' || typeof body !== 'string') throw new FormatError('sealed push: no title or body');
  const path = sitePath(url);
  return { title: cut(title, PUSH_TITLE_MAX), body: cut(body, PUSH_BODY_MAX), ...(path ? { url: path } : {}) };
}
