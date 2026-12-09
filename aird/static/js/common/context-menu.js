/**
 * Right-click, or a long-press on touch. Row actions come from the page.
 * Go to uses the links already in the bar, so hidden features stay hidden.
 * Shift+right-click keeps the browser menu.
 */
(function (global) {
  'use strict';

  if (global.AirdContextMenu) return;

  const STYLE = `
.aird-ctx{
  position:fixed;z-index:10000;min-width:12.5rem;max-width:18rem;max-height:min(70vh,28rem);
  overflow:auto;overscroll-behavior:contain;padding:0.3rem;margin:0;border-radius:0.7rem;
  background:var(--color-base-100);color:var(--color-base-content);
  border:1px solid var(--color-base-300);
  box-shadow:0 12px 32px color-mix(in oklch,var(--color-base-content) 16%,transparent);
}
.aird-ctx button{
  display:flex;width:100%;text-align:left;border:0;background:transparent;color:inherit;
  border-radius:0.45rem;padding:0.4rem 0.6rem;font:inherit;font-size:0.84rem;cursor:pointer;
}
.aird-ctx button:hover,.aird-ctx button.is-on{background:var(--color-base-200)}
.aird-ctx button[aria-current="page"]{color:var(--color-primary);font-weight:650}
.aird-ctx button.is-danger{color:var(--color-error)}
.aird-ctx button:disabled{opacity:.45;cursor:default}
.aird-ctx hr{border:0;border-top:1px solid var(--color-base-300);margin:0.25rem 0.35rem}
.aird-ctx .aird-ctx-label{
  padding:0.25rem 0.6rem 0.1rem;font-size:0.68rem;letter-spacing:0.04em;
  text-transform:uppercase;opacity:0.55;
}`;

  let menu = null;
  let active = 0;
  let items = [];

  function ensure() {
    if (menu) return menu;
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.appendChild(style);
    menu = document.createElement('div');
    menu.className = 'aird-ctx';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
    menu.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-i]');
      if (!btn || btn.disabled) return;
      run(items[Number(btn.dataset.i)]);
    });
    menu.addEventListener('contextmenu', (event) => event.preventDefault());
    menu.addEventListener('wheel', (event) => {
      event.preventDefault();
      const max = menu.scrollHeight - menu.clientHeight;
      if (max <= 0) return;
      let dy = event.deltaY;
      if (event.deltaMode === 1) dy *= 16;
      else if (event.deltaMode === 2) dy *= menu.clientHeight || 240;
      menu.scrollTop = Math.max(0, Math.min(max, menu.scrollTop + dy));
    }, { passive: false });
    return menu;
  }

  function hide() {
    if (!menu) return;
    menu.hidden = true;
    menu.innerHTML = '';
    items = [];
  }

  function runnable(item) {
    return !!(item && !item.sep && !item.labelOnly && !item.disabled);
  }

  function run(item) {
    if (!runnable(item)) return;
    hide();
    if (typeof item.action === 'function') {
      item.action();
      return;
    }
    if (!item.href) return;
    if (item.blank) global.open(item.href, '_blank', 'noopener');
    else global.location.assign(item.href);
  }

  function paint(x, y, next) {
    const el = ensure();
    items = next.filter(Boolean);
    active = Math.max(0, items.findIndex(runnable));
    el.innerHTML = items.map((item, i) => {
      if (item.sep) return '<hr>';
      if (item.labelOnly) return `<div class="aird-ctx-label">${esc(item.label)}</div>`;
      const current = item.current ? ' aria-current="page"' : '';
      const on = i === active ? ' is-on' : '';
      const danger = item.danger ? ' is-danger' : '';
      const disabled = item.disabled ? ' disabled' : '';
      return `<button type="button" role="menuitem" class="${on}${danger}" data-i="${i}"${current}${disabled}>${esc(item.label)}</button>`;
    }).join('');
    el.hidden = false;
    const pad = 8;
    const rect = el.getBoundingClientRect();
    const left = Math.min(x, global.innerWidth - rect.width - pad);
    const top = Math.min(y, global.innerHeight - rect.height - pad);
    el.style.left = `${Math.max(pad, left)}px`;
    el.style.top = `${Math.max(pad, top)}px`;
    el.querySelector('button.is-on')?.focus({ preventScroll: true });
  }

  function esc(text) {
    return String(text || '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function places() {
    const seen = new Set();
    const rows = [];
    document.querySelectorAll('.aird-nav a[href]').forEach((link) => {
      const href = link.getAttribute('href') || '';
      if (!href || href.startsWith('#')) return;
      const path = href.split('?')[0];
      if (seen.has(path)) return;
      const label = (link.getAttribute('aria-label') || link.getAttribute('title') || link.innerText || '').replace(/\s+/g, ' ').trim();
      if (!label || /aird home/i.test(label)) return;
      seen.add(path);
      rows.push({
        label,
        href,
        current: link.getAttribute('aria-current') === 'page' || link.classList.contains('is-on'),
      });
    });
    return rows;
  }

  function usableLink(link) {
    if (!link?.getAttribute) return null;
    const raw = link.getAttribute('href') || '';
    if (!raw || raw === '#' || raw.startsWith('#') || raw.startsWith('javascript:')) return null;
    return link;
  }

  function linkItems(link) {
    const href = link.href;
    const label = (link.getAttribute('aria-label') || link.getAttribute('title') || link.innerText || 'Link').replace(/\s+/g, ' ').trim();
    return [
      { label: `Open ${label}`, href },
      { label: 'Open in new tab', href, blank: true },
      { label: 'Copy link', action: () => { global.navigator.clipboard?.writeText(href).catch(() => {}); } },
    ];
  }

  function menuFor(target) {
    const link = usableLink(target.closest?.('a[href]'));
    const inNav = !!target.closest?.('.aird-nav');
    const extra = [];
    const providers = global.AirdContextMenu.providers || [];
    providers.forEach((fn) => {
      try {
        const more = fn(target);
        if (Array.isArray(more) && more.length) extra.push(...more);
      } catch (_) { /* a page menu must not break navigation */ }
    });
    if (!inNav && !link && !extra.length) return null;
    const rows = [];
    if (extra.length) rows.push(...extra);
    if (link) {
      if (rows.length) rows.push({ sep: true });
      rows.push(...linkItems(link));
    }
    const go = places();
    if (go.length) {
      if (rows.length) rows.push({ sep: true });
      rows.push({ labelOnly: true, label: 'Go to' }, ...go);
    }
    const cmd = document.querySelector('[data-aird-cmdk]');
    if (cmd) rows.push({ sep: true }, { label: 'Command palette', action: () => cmd.click() });
    return rows.filter((row, i, all) => !(row.sep && (i === 0 || i === all.length - 1 || all[i - 1]?.sep)));
  }

  function skip(event) {
    if (event.shiftKey || event.defaultPrevented) return true;
    const t = event.target;
    if (!t?.closest) return true;
    if (t.closest('input, textarea, select, [contenteditable="true"], .aird-ctx')) return true;
    const sel = global.getSelection?.();
    if (sel && !sel.isCollapsed && String(sel).trim()) return true;
    return false;
  }

  function onContext(event) {
    if (skip(event)) return;
    const rows = menuFor(event.target);
    if (!rows?.length) return;
    event.preventDefault();
    paint(event.clientX, event.clientY, rows);
  }

  let press = null;
  let swallowClick = false;
  function clearPress() {
    if (!press) return;
    global.clearTimeout(press.timer);
    press = null;
  }

  document.addEventListener('contextmenu', onContext);
  document.addEventListener('pointerdown', (event) => {
    if (menu && !menu.hidden && !event.target.closest?.('.aird-ctx')) hide();
    if (event.pointerType === 'mouse' || skip(event)) return;
    const start = { x: event.clientX, y: event.clientY, target: event.target };
    press = {
      x: start.x,
      y: start.y,
      timer: global.setTimeout(() => {
        const rows = menuFor(start.target);
        press = null;
        if (!rows?.length) return;
        swallowClick = true;
        paint(start.x, start.y, rows);
      }, 520),
    };
  });
  document.addEventListener('click', (event) => {
    if (!swallowClick) return;
    swallowClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  document.addEventListener('pointerup', clearPress);
  document.addEventListener('pointermove', (event) => {
    if (!press) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 28) clearPress();
  });
  document.addEventListener('keydown', (event) => {
    if (!menu || menu.hidden) return;
    const buttons = [...menu.querySelectorAll('button:not(:disabled)')];
    if (event.key === 'Escape') {
      event.preventDefault();
      hide();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!buttons.length) return;
      const dir = event.key === 'ArrowDown' ? 1 : -1;
      let next = buttons.findIndex((btn) => btn.classList.contains('is-on'));
      next = (next + dir + buttons.length) % buttons.length;
      menu.querySelectorAll('button').forEach((btn) => btn.classList.remove('is-on'));
      buttons[next]?.classList.add('is-on');
      buttons[next]?.focus({ preventScroll: true });
      const item = buttons[next];
      if (item) {
        const top = item.offsetTop;
        const bottom = top + item.offsetHeight;
        if (top < menu.scrollTop) menu.scrollTop = top;
        else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
      }
      active = Number(buttons[next]?.dataset.i || 0);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      run(items[active]);
    }
  });
  document.addEventListener('scroll', (event) => {
    const node = event.target;
    if (node === menu || node?.closest?.('.aird-ctx')) return;
    if (menu && !menu.hidden && menu.matches(':hover')) return;
    hide();
  }, true);

  global.AirdContextMenu = {
    providers: [],
    show: paint,
    hide,
    add(fn) {
      if (typeof fn === 'function') this.providers.push(fn);
    },
  };
})(window);
