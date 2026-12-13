/** Hold a GIF on its first frame. Play runs it three times, then holds the last frame. */

const LOOPS = 3;
const FALLBACK_LOOP_MS = 2800;

export function gifDurationMs(bytes) {
  if (!bytes || bytes.length < 13 || bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) return 0;
  let i = 13;
  if (bytes[10] & 0x80) i += 3 * (2 ** ((bytes[10] & 7) + 1));
  let cs = 0;
  let frames = 0;
  while (i < bytes.length) {
    const sep = bytes[i++];
    if (sep === 0x3b) break;
    if (sep === 0x21) {
      const label = bytes[i++];
      if (label === 0xf9 && bytes[i] === 4) {
        const delay = bytes[i + 2] | (bytes[i + 3] << 8);
        cs += delay || 10;
        frames += 1;
      }
      while (i < bytes.length) {
        const size = bytes[i++];
        if (!size) break;
        i += size;
      }
      continue;
    }
    if (sep === 0x2c) {
      if (i + 9 > bytes.length) break;
      const packed = bytes[i + 8];
      i += 9;
      if (packed & 0x80) i += 3 * (2 ** ((packed & 7) + 1));
      if (i >= bytes.length) break;
      i += 1;
      while (i < bytes.length) {
        const size = bytes[i++];
        if (!size) break;
        i += size;
      }
      continue;
    }
    break;
  }
  return frames ? cs * 10 : 0;
}

function loopMs(img) {
  const known = Number(img.dataset.gifMs) || 0;
  return known > 0 ? known : FALLBACK_LOOP_MS;
}

function syncToggle(img) {
  const btn = img._gifToggle;
  if (!btn) return;
  const playing = img.dataset.gifState === 'playing';
  btn.textContent = playing ? 'Pause' : 'Play';
  btn.setAttribute('aria-label', playing ? 'Pause GIF' : 'Play GIF');
  btn.setAttribute('aria-pressed', playing ? 'true' : 'false');
}

function isCrossOrigin(src) {
  try {
    return new URL(src, location.href).origin !== location.origin;
  } catch {
    return false;
  }
}

function freeze(img) {
  clearTimeout(img._gifTimer);
  img._gifTimer = 0;
  if (!img.isConnected) return;
  const canvas = img._gifCanvas;
  if (canvas && img.naturalWidth && !img.hidden) {
    try {
      const box = img.getBoundingClientRect();
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext('2d').drawImage(img, 0, 0);
      if (box.width) canvas.style.width = `${Math.round(box.width)}px`;
      if (box.height) canvas.style.height = `${Math.round(box.height)}px`;
      canvas.hidden = false;
    } catch {
      // The picture can't be drawn (still loading, or broken): show nothing in its place.
      canvas.hidden = true;
    }
  }
  img.dataset.gifHold = '1';
  img.hidden = true;
  img.style.visibility = '';
  if (img.getAttribute('src')) img.removeAttribute('src');
  img.dataset.gifState = 'paused';
  syncToggle(img);
}

function schedule(img) {
  clearTimeout(img._gifTimer);
  if (!img._gifStarted) img._gifStarted = Date.now();
  const elapsed = Date.now() - img._gifStarted;
  const wait = Math.max(0, loopMs(img) * LOOPS - elapsed);
  img._gifTimer = setTimeout(() => {
    if (img.dataset.gifState === 'playing') freeze(img);
  }, wait);
}

function play(img) {
  const base = img.dataset.gifSrc;
  if (!base || img.dataset.gifState === 'playing') return;
  delete img._gifStarted;
  img.hidden = false;
  if (img._gifCanvas) img._gifCanvas.hidden = true;
  img.dataset.gifState = 'playing';
  delete img.dataset.gifHold;
  const bust = `${base}${base.includes('?') ? '&' : '?'}_=${Date.now()}`;
  img.removeAttribute('src');
  requestAnimationFrame(() => {
    img.src = bust;
    if (img.complete && img.naturalWidth) schedule(img);
  });
  syncToggle(img);
}

function rememberDuration(img) {
  const src = img.dataset.gifSrc;
  if (!src || img.dataset.gifMs) return;
  const same = src.startsWith('blob:') || src.startsWith('/') || src.startsWith(location.origin);
  fetch(src, same ? { credentials: 'same-origin' } : {})
    .then(async (res) => {
      if (!res.ok) return 0;
      return gifDurationMs(new Uint8Array(await res.arrayBuffer()));
    })
    .then((ms) => {
      if (!ms || !img.isConnected) return;
      img.dataset.gifMs = String(ms);
      if (img.dataset.gifState === 'playing') schedule(img);
    })
    .catch(() => {});
}

function settle(img) {
  if (img.dataset.gifState === 'playing') schedule(img);
  else if (img.dataset.gifHold !== '1') freeze(img);
}

export function armGif(img, { controls = false, autoplay = !controls } = {}) {
  if (!img || img.dataset.gifBound === '1') return;
  img.dataset.gifBound = '1';
  img.dataset.gifSrc = img.getAttribute('src') || img.dataset.full || '';
  if (!img.dataset.gifSrc) return;
  img.removeAttribute('onerror');
  img.dataset.gifState = autoplay ? 'playing' : 'paused';
  if (!autoplay) img.style.visibility = 'hidden';
  const cross = isCrossOrigin(img.dataset.gifSrc);
  const corsLoad = (img.getAttribute('crossorigin') || '').toLowerCase() === 'anonymous';
  if (cross) img.crossOrigin = 'anonymous';
  if (cross && !corsLoad) {
    img.removeAttribute('src');
    img.src = img.dataset.gifSrc;
  }
  const canvas = document.createElement('canvas');
  canvas.className = `${img.className} chat-gif-still`.trim();
  canvas.hidden = true;
  canvas.setAttribute('aria-hidden', 'true');
  img.after(canvas);
  img._gifCanvas = canvas;
  if (controls) {
    const host = img.parentElement;
    if (host && getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'chat-gif-toggle';
    toggle.textContent = 'Pause';
    toggle.setAttribute('aria-pressed', 'true');
    toggle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (img.dataset.gifState === 'playing') freeze(img);
      else play(img);
    });
    host?.append(toggle);
    img._gifToggle = toggle;
    const badge = document.createElement('span');
    badge.className = 'chat-gif-badge';
    badge.textContent = 'GIF';
    host?.append(badge);
    syncToggle(img);
  }
  img.addEventListener('load', () => settle(img));
  img.addEventListener('error', () => {
    if (img.dataset.gifHold === '1') return;
    if (img.dataset.gifState === 'paused' && img._gifCanvas && !img._gifCanvas.hidden) return;
    img.style.visibility = '';
  });
  if (img.complete && img.naturalWidth) settle(img);
  rememberDuration(img);
}
