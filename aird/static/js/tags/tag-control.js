"use strict";

import { fetchMyUserTags } from '../user-tag-api.js';

const PALETTE = '#6366f1';
let catalogPromise = null;

export function loadTagCatalog() {
  if (!catalogPromise) {
    catalogPromise = fetchMyUserTags()
      .then((data) => data.tags || [])
      .catch(() => []);
  }
  return catalogPromise;
}

export function rememberTag(tag) {
  if (!tag || !tag.name) return;
  catalogPromise = loadTagCatalog().then((list) => {
    const name = String(tag.name).toLowerCase();
    return list.filter((item) => String(item.name || '').toLowerCase() !== name).concat(tag);
  });
}

function esc(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function chipColors(hex) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!match) return null;
  const red = Number.parseInt(match[1].slice(0, 2), 16);
  const green = Number.parseInt(match[1].slice(2, 4), 16);
  const blue = Number.parseInt(match[1].slice(4, 6), 16);
  const lum = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return { bg: '#' + match[1].toLowerCase(), fg: lum > 0.55 ? '#111827' : '#f9fafb' };
}

export function mountTagControl(root, options = {}) {
  if (!root) return;
  const maxLength = options.maxLength || 64;
  const keep = options.keep !== false;
  const placeholder = options.placeholder || 'Add tag';
  let tags = (options.tags || [])
    .map((tag) => ({ id: tag.id, name: String(tag.name || ''), color: tag.color || '' }))
    .filter((tag) => tag.name);
  let catalog = [];
  let open = false;
  let active = 0;

  root.classList.add('aird-tag-control');
  root.innerHTML = ''
    + '<div class="aird-tag-chips"></div>'
    + '<div class="aird-tag-add">'
    + '<input type="text" class="input input-bordered input-xs aird-tag-name" maxlength="' + maxLength + '" placeholder="' + esc(placeholder) + '" autocomplete="off" aria-label="' + esc(placeholder) + '">'
    + '<input type="color" class="aird-tag-color" value="' + PALETTE + '" aria-label="Tag color" title="Color for a new tag">'
    + '<button type="button" class="btn btn-ghost btn-xs aird-tag-submit">Add</button>'
    + '</div>'
    + '<div class="aird-tag-suggest" hidden></div>'
    + '<p class="aird-tag-status" hidden></p>';

  const chips = root.querySelector('.aird-tag-chips');
  const nameInput = root.querySelector('.aird-tag-name');
  const colorInput = root.querySelector('.aird-tag-color');
  const suggest = root.querySelector('.aird-tag-suggest');
  const status = root.querySelector('.aird-tag-status');

  function showError(text) {
    status.hidden = !text;
    status.textContent = text || '';
  }

  function paintChips() {
    chips.innerHTML = tags.map((tag) => {
      const colors = chipColors(tag.color);
      const style = colors ? ' style="background:' + colors.bg + ';color:' + colors.fg + '"' : '';
      return '<span class="aird-tag-chip"' + style + '>'
        + esc(tag.name)
        + '<button type="button" data-remove-tag="' + esc(tag.name) + '" aria-label="Remove ' + esc(tag.name) + '">×</button>'
        + '</span>';
    }).join('');
  }

  function matches() {
    const query = nameInput.value.trim().toLowerCase();
    if (!query) return [];
    return catalog.filter((tag) => {
      const name = String(tag.name || '');
      if (tags.some((item) => item.name.toLowerCase() === name.toLowerCase())) return false;
      return name.toLowerCase().includes(query);
    }).slice(0, 8);
  }

  function exactTag() {
    const query = nameInput.value.trim().toLowerCase();
    if (!query) return null;
    return catalog.find((tag) => String(tag.name || '').toLowerCase() === query) || null;
  }

  function paintSuggest() {
    const typed = nameInput.value.trim();
    const list = matches();
    if (!open || !typed) {
      suggest.hidden = true;
      suggest.innerHTML = '';
      return;
    }
    const exact = exactTag();
    const buttons = list.map((tag, index) => {
      const colors = chipColors(tag.color);
      const dot = colors ? '<i style="background:' + colors.bg + '"></i>' : '';
      return '<button type="button" data-pick="' + esc(tag.name) + '"' + (index === active ? ' class="is-active"' : '') + '>'
        + dot + esc(tag.name) + '</button>';
    }).join('');
    const create = exact
      ? ''
      : '<button type="button" data-create="1"' + (active === list.length ? ' class="is-active"' : '') + '>Create “' + esc(typed) + '”</button>';
    suggest.hidden = false;
    suggest.innerHTML = buttons + create;
  }

  async function add(tag) {
    showError('');
    const typed = nameInput.value.trim().replace(/\s+/g, ' ');
    const existing = tag && tag.name
      ? tag
      : exactTag();
    const name = String(existing?.name || typed || '');
    if (!name) return;
    const color = existing ? (existing.color || '') : (colorInput.value || PALETTE);
    try {
      const saved = options.onAdd
        ? await options.onAdd({ name, color, existing: existing || null })
        : { name, color };
      const next = saved && saved.name ? saved : { name, color, id: existing?.id };
      if (keep && !tags.some((item) => item.name.toLowerCase() === String(next.name).toLowerCase())) {
        tags.push({ id: next.id, name: next.name, color: next.color || color });
        tags.sort((a, b) => a.name.localeCompare(b.name));
      }
      rememberTag({ id: next.id, name: next.name, color: next.color || color });
      catalog = await loadTagCatalog();
      nameInput.value = '';
      open = false;
      active = 0;
      paintChips();
      paintSuggest();
    } catch (err) {
      showError(err && err.message ? err.message : 'Could not save the tag.');
    }
  }

  paintChips();
  loadTagCatalog().then((list) => {
    catalog = list;
  });

  function commit() {
    const exact = exactTag();
    if (exact) {
      add(exact);
      return;
    }
    const list = matches();
    if (open && list[active]) {
      add(list[active]);
      return;
    }
    add(null);
  }

  root.querySelector('.aird-tag-submit').addEventListener('click', commit);
  nameInput.addEventListener('input', () => {
    open = true;
    active = 0;
    paintSuggest();
  });
  nameInput.addEventListener('focus', () => {
    if (nameInput.value.trim()) {
      open = true;
      paintSuggest();
    }
  });
  nameInput.addEventListener('keydown', (event) => {
    const list = matches();
    const extra = nameInput.value.trim() && !exactTag() ? 1 : 0;
    const count = list.length + extra;
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
      event.preventDefault();
      open = true;
      const step = event.key === 'ArrowDown' ? 1 : count - 1;
      active = (active + step) % count;
      paintSuggest();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      commit();
    }
  });
  suggest.addEventListener('mousedown', (event) => event.preventDefault());
  suggest.addEventListener('click', (event) => {
    if (event.target.closest('[data-create]')) {
      add(null);
      return;
    }
    const pick = event.target.closest('[data-pick]');
    if (!pick) return;
    const tag = catalog.find((item) => item.name === pick.dataset.pick);
    if (tag) add(tag);
  });
  chips.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-remove-tag]');
    if (!button) return;
    const tag = tags.find((item) => item.name === button.dataset.removeTag);
    if (!tag) return;
    showError('');
    try {
      if (options.onRemove) await options.onRemove(tag);
      tags = tags.filter((item) => item.name !== tag.name);
      paintChips();
    } catch (err) {
      showError(err && err.message ? err.message : 'Could not remove the tag.');
    }
  });
  root.addEventListener('focusout', () => {
    setTimeout(() => {
      if (root.contains(document.activeElement)) return;
      open = false;
      paintSuggest();
    }, 0);
  });
}
