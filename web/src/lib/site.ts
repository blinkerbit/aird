// The server's public address, for links people share (meeting links,
// invitations). The server puts AIRD_PUBLIC_BASE_URL's origin on the app page
// as #app's data-site, so a page opened under another name (a hosting
// provider's own domain, or www.) still hands out the public one.
// Re-exported from '@shell'.

/** An http(s) origin (lowercased by URL), or '' for anything else. */
export function readSite(value: string | null | undefined): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : '';
  } catch {
    return '';
  }
}

/** The address shared links start with: the server's public address when the page has one, else this page's origin. */
export function siteOrigin(place: Pick<Location, 'origin'> = globalThis.location): string {
  const root = typeof document === 'undefined' ? null : document.getElementById('app');
  return readSite(root?.dataset.site) || place.origin;
}
