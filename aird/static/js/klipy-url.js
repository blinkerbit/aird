const MEDIA = /^static\d*\.klipy\.com$/i;

export function klipyMediaUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    if (!MEDIA.test(url.hostname)) return '';
    return url.href;
  } catch {
    return '';
  }
}

export function klipyPage(value, id) {
  const safeId = String(id || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 80);
  const fallback = safeId ? `https://klipy.com/gifs/${safeId}` : 'https://klipy.com/';
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return fallback;
    const host = url.hostname.toLowerCase();
    if (host !== 'klipy.com' && host !== 'www.klipy.com') return fallback;
    return url.href;
  } catch {
    return fallback;
  }
}
