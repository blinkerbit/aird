// The `_xsrf` cookie: Tornado's XSRF token, sent back as X-XSRFToken. Kept on
// its own so guest pages (engine/guest) can read it without the engine.
export function readXsrfCookie(): string {
  if (typeof document === 'undefined') return '';
  const match = /(?:^|; )_xsrf=([^;]*)/.exec(document.cookie);
  return match?.[1] ? decodeURIComponent(match[1]) : '';
}
