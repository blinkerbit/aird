// KLIPY media links: only https images on KLIPY's static hosts are shown,
// whatever the server sends, as on the old page (klipy-url.js).
const MEDIA_HOST = /^static\d*\.klipy\.com$/i;

/** The link when it is an https URL on static*.klipy.com without credentials, else ''. */
export function klipyMediaUrl(value: string | undefined): string {
  if (!value) return '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  return MEDIA_HOST.test(url.hostname) ? url.href : '';
}
