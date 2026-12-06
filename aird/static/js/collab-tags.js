"use strict";

import { createUserTag, fetchMyUserTags } from './user-tag-api.js';
import { mountTagControl } from './tags/tag-control.js';

export function tagIdsFieldHtml() {
  return `<div class="collab-field collab-tag-field" data-tag-picker>
    <span>Tags</span>
    <div data-aird-tag></div>
  </div>`;
}

export function readTagIds(root) {
  return [...root.querySelectorAll('[data-tag-picker] [data-tag-id]')]
    .filter((el) => el.type !== 'checkbox' || el.checked)
    .map((el) => Number(el.value))
    .filter(Boolean);
}

export async function hydrateTagPicker(root, selectedIds = [], options = {}) {
  const host = root.querySelector?.('[data-tag-picker]') || null;
  if (!host) return;
  let slot = host.querySelector('[data-aird-tag]');
  if (!slot) {
    slot = document.createElement('div');
    host.appendChild(slot);
  }

  let tags = [];
  try {
    const data = await fetchMyUserTags();
    tags = data.tags || [];
  } catch {
    tags = [];
  }
  if (!host.isConnected) return;

  const known = new Map(tags.map((tag) => [Number(tag.id), tag]));
  const selected = new Set((selectedIds || []).map(Number).filter((id) => known.has(id)));

  const emit = (notify = true) => {
    host.querySelectorAll('[data-tag-id]').forEach((node) => node.remove());
    selected.forEach((id) => {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.dataset.tagId = String(id);
      input.value = String(id);
      host.appendChild(input);
    });
    if (notify) options.onChange?.([...selected]);
  };

  async function resolve(name) {
    const again = await fetchMyUserTags();
    return (again.tags || []).find((tag) => String(tag.name || '').toLowerCase() === name.toLowerCase()) || null;
  }

  emit(false);
  mountTagControl(slot, {
    tags: [...selected].map((id) => known.get(id)).filter(Boolean),
    maxLength: 64,
    onAdd: async ({ name, color, existing }) => {
      let tag = existing && existing.id ? existing : known.get(Number(existing?.id));
      if (!tag) {
        tag = [...known.values()].find((item) => String(item.name || '').toLowerCase() === name.toLowerCase()) || null;
      }
      if (!tag) {
        const { ok, status, data } = await createUserTag(name, { access: 'none', color });
        tag = ok ? data : null;
        if (!tag && status === 409) tag = await resolve(name);
        if (!tag) throw new Error((data && data.error) || 'Could not create the tag');
      }
      known.set(Number(tag.id), tag);
      selected.add(Number(tag.id));
      emit();
      return tag;
    },
    onRemove: async (tag) => {
      const match = [...known.values()].find((item) => String(item.name || '').toLowerCase() === String(tag.name || '').toLowerCase());
      if (match) selected.delete(Number(match.id));
      emit();
    },
  });
}
