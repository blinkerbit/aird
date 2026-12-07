const MEDIA = /^(?:i|media\d*)\.giphy\.com$/i;

export function giphyMediaUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    if (!MEDIA.test(url.hostname)) return '';
    return url.href;
  } catch {
    return '';
  }
}

export function giphyPage(value, id) {
  const safeId = String(id || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
  const fallback = safeId ? `https://giphy.com/gifs/${safeId}` : 'https://giphy.com/';
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return fallback;
    const host = url.hostname.toLowerCase();
    if (host !== 'giphy.com' && host !== 'www.giphy.com') return fallback;
    return url.href;
  } catch {
    return fallback;
  }
}
