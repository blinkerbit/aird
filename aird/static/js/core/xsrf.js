/**
 * XSRF helpers — canonical implementation.
 *
 * The classic transfer scripts call `globalThis.AirdCore.getXSRFToken()`; the
 * web app puts this function there (web/src/lib/legacy/transfers/engine.ts).
 */

/** Read the `_xsrf` cookie value, or '' when absent. */
export function getXSRFToken() {
  const m = /(?:^|; )_xsrf=([^;]*)/.exec(document.cookie);
  return m ? decodeURIComponent(m[1]) : '';
}

/** Merge an `X-XSRFToken` header into a plain headers object. */
export function xsrfHeaders(extra) {
  return { ...(extra || {}), 'X-XSRFToken': getXSRFToken() };
}
