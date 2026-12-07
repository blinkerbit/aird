import { giphyMediaUrl } from './giphy-url.js';
import { armGif } from './gif-run.js';

function attr(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;');
}

export function mountGiphyPicker(root, { search, onPick, onUpload }) {
  if (!root || root.dataset.mounted === '1') return { reset() {} };
  root.dataset.mounted = '1';
  root.innerHTML = `
    <input type="search" class="chat-gif-search" placeholder="Search GIPHY" aria-label="Search GIPHY" autocomplete="off">
    <div class="chat-gif-scroll">
      <div class="chat-gif-grid"></div>
    </div>
    <div class="chat-gif-foot">
      <button type="button" class="chat-gif-upload">Upload a GIF</button>
      <a class="chat-gif-brand" href="https://giphy.com/" target="_blank" rel="noopener noreferrer">Powered by GIPHY</a>
    </div>`;
  const input = root.querySelector('.chat-gif-search');
  const scroller = root.querySelector('.chat-gif-scroll');
  const grid = root.querySelector('.chat-gif-grid');
  const byId = new Map();
  let timer = 0;
  let query = '';
  let next = null;
  let loading = false;
  let seq = 0;

  function paint(items, replace) {
    const html = items.map((item) => {
      const src = giphyMediaUrl(item.preview || item.url);
      if (!src || !item.id) return '';
      byId.set(item.id, item);
      const w = Number(item.width) > 0 ? Number(item.width) : 200;
      const h = Number(item.height) > 0 ? Number(item.height) : 112;
      return `<button type="button" class="chat-gif-item" data-id="${attr(item.id)}" aria-label="${attr(item.title || 'GIF')}"><img src="${attr(src)}" alt="" width="${w}" height="${h}" crossorigin="anonymous" decoding="async"></button>`;
    }).join('');
    if (replace) grid.innerHTML = html || '<p class="chat-gif-empty">No GIFs</p>';
    else if (html) grid.insertAdjacentHTML('beforeend', html);
    grid.querySelectorAll('.chat-gif-item img').forEach((img) => armGif(img, { autoplay: true }));
  }

  async function load(replace) {
    const token = ++seq;
    loading = true;
    if (replace) {
      byId.clear();
      next = null;
      grid.innerHTML = '<p class="chat-gif-empty">Loading…</p>';
    }
    const start = replace ? 0 : next;
    try {
      const data = await search(query, start || 0);
      if (token !== seq) return;
      const items = Array.isArray(data?.results) ? data.results : [];
      next = Number.isFinite(data?.next) ? data.next : null;
      if (replace && !items.length) grid.innerHTML = '<p class="chat-gif-empty">No GIFs</p>';
      else paint(items, replace);
    } catch (err) {
      if (token !== seq) return;
      next = null;
      if (replace) {
        grid.innerHTML = `<p class="chat-gif-empty">${attr(err?.message || 'GIPHY is unavailable')}</p>`;
      }
    } finally {
      if (token === seq) loading = false;
    }
  }

  let dragged = false;
  let scrollMark = 0;
  let touchY = 0;

  function markScrolled() {
    root.dataset.scrolled = '1';
    clearTimeout(scrollMark);
    scrollMark = setTimeout(() => { delete root.dataset.scrolled; }, 400);
  }

  function wheelPixels(event) {
    let dy = event.deltaY;
    if (event.deltaMode === 1) dy *= 16;
    else if (event.deltaMode === 2) dy *= scroller.clientHeight || 240;
    return dy;
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      query = input.value.trim();
      scroller.scrollTop = 0;
      load(true);
    }, 250);
  });
  scroller.addEventListener('scroll', () => {
    if (loading || next == null) return;
    if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 48) return;
    load(false);
  }, { passive: true });
  root.addEventListener('wheel', (event) => {
    if (event.target.closest('input, textarea')) return;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    scroller.scrollTop += wheelPixels(event);
    markScrolled();
  }, { passive: false });
  root.addEventListener('touchstart', (event) => {
    dragged = false;
    touchY = event.touches[0]?.clientY || 0;
  }, { passive: true });
  root.addEventListener('touchmove', (event) => {
    if (event.target.closest('input, textarea')) return;
    const y = event.touches[0]?.clientY || 0;
    const dy = touchY - y;
    touchY = y;
    const max = scroller.scrollHeight - scroller.clientHeight;
    const top = scroller.scrollTop;
    if (max <= 0 || (dy < 0 && top <= 0) || (dy > 0 && top >= max - 1)) event.preventDefault();
    if (Math.abs(dy) > 2) {
      dragged = true;
      markScrolled();
    }
  }, { passive: false });
  grid.addEventListener('click', (event) => {
    if (dragged) {
      dragged = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const btn = event.target.closest('.chat-gif-item');
    if (!btn) return;
    const item = byId.get(btn.dataset.id || '');
    if (item) onPick(item);
  });
  root.querySelector('.chat-gif-upload')?.addEventListener('click', () => {
    if (dragged) {
      dragged = false;
      return;
    }
    onUpload?.();
  });

  function layout() {
    scroller.style.flex = '1 1 0px';
    scroller.style.height = '0px';
    const fitted = Math.floor(scroller.getBoundingClientRect().height);
    const height = fitted >= 96 ? fitted : Math.max(96, root.clientHeight - input.offsetHeight - 72);
    scroller.style.flex = '0 0 auto';
    scroller.style.height = `${height}px`;
  }

  return {
    layout,
    reset() {
      input.value = '';
      query = '';
      layout();
      scroller.scrollTop = 0;
      load(true);
    },
  };
}
