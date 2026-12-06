"use strict";

import { mountTagControl } from './tag-control.js';

const root = document.getElementById('fromChatSection');
if (root) {
  const owner = root.dataset.owner || '';

  function token() {
    const match = document.cookie.match(/(?:^|; )_xsrf=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  async function save(key, name, op, color) {
    const body = new URLSearchParams();
    body.set('_xsrf', token());
    body.set('item', key);
    body.set('tag', name);
    body.set('op', op);
    body.set('user', owner);
    if (color && op === 'add') body.set('color', color);
    const response = await fetch('/library', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-XSRFToken': token(),
        'X-Library-Tag': '1',
      },
      body,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Could not save the tag.');
  }

  function syncRow(el, name, op) {
    const row = el.closest('.library-file');
    if (!row) return;
    const tags = (row.getAttribute('data-tags') || '').split('|').filter(Boolean);
    const next = op === 'remove'
      ? tags.filter((item) => item.toLowerCase() !== name.toLowerCase())
      : (tags.some((item) => item.toLowerCase() === name.toLowerCase()) ? tags : tags.concat(name).sort((a, b) => a.localeCompare(b)));
    row.setAttribute('data-tags', next.join('|'));
  }

  root.querySelectorAll('[data-aird-tag]').forEach((el) => {
    let initial = [];
    try {
      initial = JSON.parse(el.dataset.initial || '[]');
    } catch {
      initial = [];
    }
    mountTagControl(el, {
      tags: initial,
      maxLength: 32,
      onAdd: async ({ name, color }) => {
        await save(el.dataset.key || '', name, 'add', color);
        syncRow(el, name, 'add');
        return { name, color };
      },
      onRemove: async (tag) => {
        await save(el.dataset.key || '', tag.name, 'remove');
        syncRow(el, tag.name, 'remove');
      },
    });
  });
}
