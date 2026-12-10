// What the shared-link pages ask the server. Writes carry X-XSRFToken from the
// _xsrf cookie the page sets.
import { createHttp, type Http, readXsrfCookie } from '@engine/guest';

let client: Http | null = null;

function http(): Http {
  client ??= createHttp({ xsrf: readXsrfCookie });
  return client;
}

/** Tests hand in their own client. */
export function setHttp(next: Http | null): void {
  client = next;
}

const enc = encodeURIComponent;

/** The link itself. */
export const sharePath = (sid: string): string => `/shared/${enc(sid)}`;

/**
 * Check an access code. On success the server sets a cookie for an hour
 * (share_token_<sid>, on /shared/<sid>); a wrong code is a 403, too many
 * tries a 429.
 */
export async function verifyCode(sid: string, code: string): Promise<void> {
  await http().post(`${sharePath(sid)}/verify`, { token: code });
}

/** A shared file: to save (`download`) or to show in the browser (`raw`). */
export function fileUrl(sid: string, path: string, mode: 'download' | 'raw'): string {
  const parts = path.split('/').map(enc).join('/');
  return `${sharePath(sid)}/file/${parts}?${mode === 'download' ? 'download=1' : 'mode=raw'}`;
}

/** Where "Sign in" goes, coming back to `next`. */
export function loginUrl(next: string): string {
  return `/login?next=${enc(next)}`;
}
