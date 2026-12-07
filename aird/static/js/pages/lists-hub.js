import { apiJson } from '../collab-api.js';
import { listDialog, sharePicker } from '../collab-ui.js';
import { hydrateTagPicker } from '../collab-tags.js';
import { tagChipsRow } from '../collab/tag-chips.js';
import { fetchMyUserTags } from '../user-tag-api.js';
import { mountBlockCanvas } from '../collab/blocks/block-canvas.js';

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s ?? '';
  return d.innerHTML;
}

function remindersEnabled(root) {
  return root?.dataset?.reminders === '1';
}

function isMobile() {
  return window.matchMedia('(max-width: 900px)').matches;
}

function listMatchesTag(list, tagName) {
  if (!tagName) return true;
  return (list.tags || []).some((t) => t.name === tagName);
}

function progressLabel(list) {
  const p = list.progress || {};
  if (!p.total) return '';
  return `${p.done || 0}/${p.total}`;
}

function dueHint(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString();
}

export function initListsHub(root) {
  const me = root?.dataset.me || '';
  const railEl = document.getElementById('listsRail');
  const boardEl = document.getElementById('listsBoard');
  const editorEl = document.getElementById('listsEditor');
  const bodyEl = document.getElementById('listsHubBody');

  let groups = [];
  let lists = [];
  let tagCatalog = [];
  let selectedGroupId = '';
  const params = new URLSearchParams(location.search);
  let activeListId = params.get('id') || '';
  let noteId = params.get('note') || '';
  let noteMode = 'write';
  let selected = [];
  let armDraft = false;
  let tagFilter = '';
  let mobileView = noteId ? 'note' : activeListId ? 'detail' : 'lists';
  let selectedGroupIdInit = false;
  let detail = null;

  const mq = window.matchMedia('(max-width: 900px)');
  mq.addEventListener('change', () => paint());

  function groupViewing(id) {
    return !activeListId && selectedGroupId === id;
  }

  function groupName(id) {
    if (id === '__all__') return 'All lists';
    if (!id) return 'Ungrouped';
    return groups.find((group) => group.id === id)?.name || 'Group';
  }

  function openGroup(id) {
    itemScopeId = '';
    groupDetail = null;
    groupDetailGen += 1;
    selectedGroupId = id;
    activeListId = '';
    detail = null;
    noteId = '';
    syncUrl();
    if (isMobile()) setMobileView('group');
    paint();
    rememberGroup(id);
  }

  function filteredLists() {
    return lists.filter((list) => {
      if (!listMatchesTag(list, tagFilter)) return false;
      if (selectedGroupId === '__all__') return true;
      const gid = list.group_id || '';
      return gid === selectedGroupId;
    });
  }

  function setMobileView(view) {
    mobileView = view;
    if (bodyEl) bodyEl.dataset.mobileView = view;
  }

  function syncUrl() {
    const params = new URLSearchParams();
    if (activeListId) params.set('id', activeListId);
    if (noteId) params.set('note', noteId);
    const q = params.toString();
    history.replaceState(null, '', q ? `/lists?${q}` : '/lists');
  }

  const pinKey = 'aird-list-pins';
  let pins = { lists: [], tags: [] };
  try { pins = { lists: [], tags: [], ...JSON.parse(localStorage.getItem(pinKey) || '{}') }; } catch { pins = { lists: [], tags: [] }; }

  function savePins() {
    localStorage.setItem(pinKey, JSON.stringify(pins));
  }

  function listById(id) {
    return lists.find((row) => row.id === id);
  }

  function shareMark(list) {
    const items = Number(list.item_share_count) || 0;
    const people = Number(list.share_count) || 0;
    if (!items && !people) return '';
    const label = items
      ? `${items} item${items === 1 ? '' : 's'} shared`
      : `Shared with ${people}`;
    return `<button type="button" class="ub-share" data-share-list="${esc(list.id)}" aria-label="${esc(label)}" title="${esc(label)}">@${items || people}</button>`;
  }

  function listButton(list) {
    const on = list.id === activeListId;
    const starred = pins.lists.includes(list.id);
    return `<div class="ub-list ${on ? 'is-active' : ''}" data-drop-list="${esc(list.id)}">
      <button type="button" class="ub-list-open" data-open-list="${esc(list.id)}"><span>${esc(list.title || 'List')}</span></button>
      ${shareMark(list)}
      <button type="button" class="ub-pin ${starred ? 'is-on' : ''}" data-pin-list="${esc(list.id)}" aria-label="${starred ? 'Unpin list' : 'Pin list'}">★</button>
    </div>`;
  }

  function wireShareMarks(scope) {
    scope.querySelectorAll('[data-share-list]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openList(btn.dataset.shareList).then(() => openDetails('people'));
      });
    });
  }

  function renderRail() {
    if (!railEl) return;
    const pinnedLists = pins.lists.map(listById).filter(Boolean);
    const groupBlocks = groups.map((group) => {
      const rows = lists.filter((list) => (list.group_id || '') === group.id);
      const sharedLists = rows.filter((list) => (Number(list.item_share_count) || 0) + (Number(list.share_count) || 0) > 0).length;
      const groupShare = sharedLists
        ? `<button type="button" class="ub-share" data-share-group="${esc(group.id)}" aria-label="${sharedLists} shared list${sharedLists === 1 ? '' : 's'}" title="${sharedLists} shared list${sharedLists === 1 ? '' : 's'}">@${sharedLists}</button>`
        : '';
      return `<section class="ub-fold" data-drop-group="${esc(group.id)}">
        <header class="${groupViewing(group.id) ? 'is-active' : ''}">
          <button type="button" class="ub-fold-open" data-open-group="${esc(group.id)}">${esc(group.name)}</button>
          ${groupShare}
          <span>${rows.length}</span>
          ${group.can_edit === false ? '' : `<button type="button" data-rename-group="${esc(group.id)}" aria-label="Rename">✎</button>
          <button type="button" data-remove-group="${esc(group.id)}" aria-label="Remove">✕</button>`}
        </header>
        ${rows.map(listButton).join('') || ''}
      </section>`;
    }).join('');
    const loose = lists.filter((list) => !list.group_id);
    const tagRows = pins.tags.map((tag) => `
      <div class="ub-tag">
        <button type="button" data-pin-filter="${esc(tag)}">#${esc(tag)}</button>
        <button type="button" data-unpin-tag="${esc(tag)}" aria-label="Unpin">✕</button>
      </div>`).join('');
    const nav = document.getElementById('listsRailNav') || railEl;
    nav.innerHTML = `
      <div class="ub-side-scroll">
        <section class="ub-block ub-block--primary">
          <button type="button" class="ub-nav ${groupViewing('__all__') ? 'is-active' : ''}" data-open-group="__all__">All lists <span>${lists.length}</span></button>
        </section>
        <section class="ub-block">
          <div class="ub-label">Pinned lists</div>
          ${pinnedLists.length ? pinnedLists.map(listButton).join('') : '<p class="ub-empty">None pinned</p>'}
        </section>
        <section class="ub-block">
          <div class="ub-label">Groups</div>
          ${groupBlocks || '<p class="ub-empty">No groups</p>'}
          <section class="ub-fold" data-drop-group="">
            <header class="${groupViewing('') ? 'is-active' : ''}">
              <button type="button" class="ub-fold-open" data-open-group="">Ungrouped</button>
              <span>${loose.length}</span>
            </header>
            ${loose.map(listButton).join('')}
          </section>
        </section>
        <section class="ub-block">
          <div class="ub-label">Pinned tags</div>
          ${tagRows || '<p class="ub-empty">Pin tags from the filter</p>'}
        </section>
      </div>
      <button type="button" class="ub-new" data-side-new>+ New list</button>`;

    railEl.querySelectorAll('[data-open-group]').forEach((btn) => {
      btn.addEventListener('click', () => openGroup(btn.dataset.openGroup ?? ''));
    });
    wireShareMarks(railEl);
    railEl.querySelectorAll('[data-share-group]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openGroup(btn.dataset.shareGroup);
        openDetails('people');
      });
    });
    railEl.querySelectorAll('[data-open-list]').forEach((btn) => {
      btn.addEventListener('click', () => openList(btn.dataset.openList));
      btn.addEventListener('dblclick', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const list = listById(btn.dataset.openList);
        if (list) beginRename(list, btn);
      });
    });
    railEl.querySelectorAll('[data-pin-list]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        const id = btn.dataset.pinList;
        pins.lists = pins.lists.includes(id) ? pins.lists.filter((row) => row !== id) : [...pins.lists, id];
        savePins();
        paintRail();
      });
    });
    railEl.querySelectorAll('[data-pin-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        editorEl?.querySelector('[data-block-root]')?._blocks?.toggleTag(btn.dataset.pinFilter);
      });
    });
    railEl.querySelectorAll('[data-unpin-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const index = pins.tags.indexOf(btn.dataset.unpinTag);
        if (index >= 0) pins.tags.splice(index, 1);
        savePins();
        paintRail();
        editorEl?.querySelector('[data-block-root]')?._blocks?.refreshPins();
      });
    });
    railEl.querySelector('[data-side-new]')?.addEventListener('click', () => {
      document.getElementById('listsNewBtn')?.click();
    });
    railEl.querySelectorAll('.ub-list').forEach((row) => {
      row.draggable = true;
      row.addEventListener('dragstart', (event) => {
        event.dataTransfer.setData('text/list-id', row.dataset.dropList);
      });
    });
    railEl.querySelectorAll('[data-drop-group]').forEach((zone) => {
      zone.addEventListener('dragover', (e) => {
        e.preventDefault();
        zone.classList.add('is-drop-target');
      });
      zone.addEventListener('dragleave', () => zone.classList.remove('is-drop-target'));
      zone.addEventListener('drop', async (e) => {
        e.preventDefault();
        zone.classList.remove('is-drop-target');
        const id = e.dataTransfer.getData('text/list-id');
        if (!id) return;
        const gid = zone.dataset.groupId;
        if (gid === '__all__') return;
        await apiJson(`/api/lists/${id}/group`, {
          method: 'POST',
          body: { group_id: gid },
        });
        await refresh(false);
      });
    });
    railEl.querySelectorAll('[data-tag-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.dataset.tagFilter;
        tagFilter = tagFilter === name ? '' : name;
        paintBoard();
        paintRail();
      });
    });
    railEl.querySelectorAll('[data-remove-group]').forEach((btn) => {
      btn.addEventListener('click', async (event) => {
        event.stopPropagation();
        if (!window.confirm('Remove this group? Lists will become ungrouped for you.')) return;
        await apiJson(`/api/list-groups/${btn.dataset.removeGroup}`, { method: 'DELETE', body: {} });
        if (selectedGroupId === btn.dataset.removeGroup) selectedGroupId = '';
        await refresh(false);
      });
    });
    railEl.querySelectorAll('[data-rename-group]').forEach((btn) => {
      btn.addEventListener('click', async (event) => {
        event.stopPropagation();
        const group = groups.find((g) => g.id === btn.dataset.renameGroup);
        if (!group) return;
        const input = document.createElement('input');
        input.className = 'list-rename';
        input.value = group.name;
        btn.replaceWith(input);
        input.focus();
        input.select();
        let closed = false;
        const finish = async (save) => {
          if (closed) return;
          closed = true;
          const name = input.value.trim();
          if (!save || !name || name === group.name) {
            paintRail();
            return;
          }
          await apiJson(`/api/list-groups/${group.id}`, { method: 'PATCH', body: { name } });
          await refresh(false);
        };
        input.addEventListener('keydown', (key) => {
          if (key.key === 'Enter') finish(true);
          if (key.key === 'Escape') finish(false);
        });
        input.addEventListener('blur', () => finish(true));
      });
    });
  }

  let renameLock = false;

  function paintRail() {
    if (renameLock) return;
    renderRail();
  }

  let tagMenu = null;
  let tagMenuCloser = null;

  function closeTagMenu() {
    tagMenu?.remove();
    tagMenu = null;
    if (tagMenuCloser) {
      document.removeEventListener('pointerdown', tagMenuCloser, true);
      tagMenuCloser = null;
    }
  }

  async function saveListTags(listId, ids) {
    closeTagMenu();
    await apiJson(`/api/lists/${listId}`, { method: 'PATCH', body: { tag_ids: ids } });
    await refresh(false);
    if (activeListId === listId) applyDetail(await apiJson(`/api/lists/${listId}`));
  }

  async function openTagMenu(listId, anchor) {
    closeTagMenu();
    const list = (detail?.id === listId ? detail : null) || lists.find((row) => row.id === listId);
    if (!list) return;
    const mine = list.organizer === me;
    const current = list.tags || [];
    const have = new Set(current.map((tag) => Number(tag.id)));
    let choices = [];
    if (mine) {
      const { tags } = await fetchMyUserTags();
      choices = (tags || []).filter((tag) => !have.has(Number(tag.id)));
    }
    const menu = document.createElement('div');
    menu.className = 'lists-tag-menu';
    const haveHtml = current.map((tag) => {
      const label = esc(tag.display_name || tag.name);
      return mine
        ? `<button type="button" data-drop-tag="${esc(String(tag.id))}">#${label} ✕</button>`
        : `<span class="collab-hint">#${label}</span>`;
    }).join('');
    const addHtml = mine
      ? (choices.length
        ? `<input class="input input-bordered input-sm" data-tag-filter placeholder="Type to add a tag" autocomplete="off"><div data-tag-choices></div>`
        : '<p class="collab-hint">No more tags. <a href="/tags">Create one</a>.</p>')
      : (current.length ? '' : '<p class="collab-hint">No tags</p>');
    menu.innerHTML = `${haveHtml}${addHtml}`;
    document.body.appendChild(menu);
    const rect = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${rect.bottom + 4}px`;
    tagMenu = menu;
    menu.querySelectorAll('[data-drop-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const drop = Number(btn.dataset.dropTag);
        saveListTags(listId, [...have].filter((id) => id !== drop)).catch((err) => showError(err.message || 'Could not save'));
      });
    });
    const paintChoices = () => {
      const box = menu.querySelector('[data-tag-choices]');
      const field = menu.querySelector('[data-tag-filter]');
      if (!box || !field) return;
      const q = field.value.trim().toLowerCase();
      const shown = choices.filter((tag) => !q || String(tag.name || '').toLowerCase().includes(q)).slice(0, 8);
      box.innerHTML = !q
        ? '<p class="collab-hint">Type to find a tag</p>'
        : shown.length
          ? shown.map((tag) => `<button type="button" data-pick-tag="${esc(String(tag.id))}">${esc(tag.name)}</button>`).join('')
          : '<p class="collab-hint">No matching tags</p>';
      box.querySelectorAll('[data-pick-tag]').forEach((btn) => {
        btn.addEventListener('click', () => {
          saveListTags(listId, [...have, Number(btn.dataset.pickTag)]).catch((err) => showError(err.message || 'Could not save'));
        });
      });
    };
    paintChoices();
    menu.querySelector('[data-tag-filter]')?.addEventListener('input', paintChoices);
    menu.querySelector('[data-tag-filter]')?.focus();
    tagMenuCloser = (event) => {
      if (menu.contains(event.target) || anchor.contains(event.target)) return;
      closeTagMenu();
    };
    document.addEventListener('pointerdown', tagMenuCloser, true);
  }

  let itemScopeId = '';
  let detailFocus = '';
  let detailGen = 0;
  let groupDetail = null;
  let groupDetailGen = 0;

  function openDetails(focus, itemId) {
    if (itemId !== undefined) itemScopeId = itemId || '';
    if (!itemScopeId) editorEl?.querySelectorAll('.block-row.is-active').forEach((row) => row.classList.remove('is-active'));
    detailFocus = focus || '';
    setMetaCollapsed(false);
    paintDetails(true);
  }

  function wireAddTag(scope) {
    scope.querySelectorAll('[data-add-tag]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openTagMenu(btn.dataset.addTag, btn);
      });
    });
  }

  function addTagButton(list) {
    if (list.organizer !== me) return '';
    return `<button type="button" class="lists-add-tag" data-add-tag="${esc(list.id)}" draggable="false" aria-label="Add tag" title="Add tag">+</button>`;
  }

  function listMeta(list) {
    const due = list.next_due ? dueHint(list.next_due) : '';
    const prog = progressLabel(list);
    const bits = [list.organizer || '', prog, due ? `Due ${due}` : ''].filter(Boolean);
    return bits.join(' · ');
  }

  function listCard(list) {
    const tags = list.tags || [];
    const preview = (list.preview || []).map((row) => (
      row.kind === 'note'
        ? `<button type="button" class="lists-card-line" data-list-id="${esc(list.id)}" data-open-note="${esc(row.id)}">${esc(row.title)}</button>`
        : `<span class="lists-card-line">${row.kind === 'bullet' ? '•' : '☐'} ${esc(row.title)}</span>`
    )).join('');
    return `<article class="lists-card ${list.id === activeListId ? 'is-active' : ''}" draggable="true" data-list-id="${esc(list.id)}">
      <button type="button" class="lists-card-open" data-open-list="${esc(list.id)}">
        <strong class="lists-card-title">${esc(list.title)}</strong>
        <span class="lists-card-aside">${esc(listMeta(list))}</span>
        ${tags.length ? tagChipsRow(tags) : ''}
      </button>
      ${shareMark(list)}
      ${preview ? `<div class="lists-card-preview">${preview}</div>` : ''}
      ${addTagButton(list)}
    </article>`;
  }

  function paintBoard() {
    if (!boardEl) return;
    const rows = filteredLists();
    const heading = groupName(selectedGroupId);
    if (isMobile()) {
      boardEl.innerHTML = `
        <header class="ub-doc-head">
          <button type="button" class="ub-back" data-back-rail>Back</button>
          <h1 class="ub-title">${esc(heading)} <span class="lists-rail-count">${rows.length}</span></h1>
        </header>
        <div class="lists-mobile-rows">
          ${rows.length ? rows.map((l) => `<div class="lists-row ${l.id === activeListId ? 'is-active' : ''}">
            <button type="button" class="lists-row-open" data-open-list="${esc(l.id)}">
              <span class="lists-row-title">${esc(l.title)}</span>
              <span class="lists-card-aside">${esc(listMeta(l))}</span>
              ${(l.tags || []).length ? tagChipsRow(l.tags || []) : ''}
            </button>
            ${shareMark(l)}
            ${addTagButton(l)}
          </div>`).join('') : '<div class="collab-empty">No lists here.</div>'}
        </div>`;
    boardEl.querySelector('[data-back-rail]')?.addEventListener('click', () => {
      setMobileView('lists');
      bodyEl?.classList.remove('is-group-view');
      paintRail();
    });
    boardEl.querySelectorAll('[data-open-list]').forEach((btn) => {
      btn.addEventListener('click', () => openList(btn.dataset.openList));
    });
    wireShareMarks(boardEl);
    wireAddTag(boardEl);
    return;
  }
    boardEl.innerHTML = `
      <header class="ub-doc-head">
        <h1 class="ub-title">${esc(heading)} <span class="lists-rail-count">${rows.length}</span></h1>
      </header>
      <div class="lists-card-grid">${rows.length ? rows.map(listCard).join('') : '<div class="collab-empty">No lists in this group.</div>'}</div>`;
    boardEl.querySelectorAll('.lists-card').forEach((card) => {
      card.addEventListener('dragstart', (e) => {
        if (e.target.closest('[data-add-tag], a')) {
          e.preventDefault();
          return;
        }
        e.dataTransfer.setData('text/list-id', card.dataset.listId);
        card.classList.add('is-dragging');
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('is-dragging');
        if (pendingBoard) reloadBoard().catch(() => {});
      });
    });
    boardEl.querySelectorAll('[data-open-list]').forEach((btn) => {
      btn.addEventListener('click', () => openList(btn.dataset.openList));
    });
    boardEl.querySelectorAll('[data-open-note]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        openNote(btn.dataset.listId, btn.dataset.openNote);
      });
    });
    wireShareMarks(boardEl);
    wireAddTag(boardEl);
  }

  function showError(message) {
    let node = document.getElementById('listsBanner');
    if (!node && editorEl) {
      node = document.createElement('p');
      node.id = 'listsBanner';
      node.className = 'list-banner';
      editorEl.before(node);
    }
    if (!node) return;
    node.hidden = !message;
    node.textContent = message || '';
  }

  function paintEditor(list) {
    if (!editorEl) return;
    detail = list;
    if (!list) {
      editorEl.classList.remove('is-locked', 'is-item-locked');
      editorEl.innerHTML = '<div class="collab-empty">Select a list to edit items.</div>';
      const filter = document.getElementById('listsTagFilter');
      if (filter) filter.innerHTML = '';
      closeInspector();
      paintMeta(null);
      return;
    }
    lockEditor(list);
    closeInspector();
    editorEl.innerHTML = `
      ${isMobile() ? '<button type="button" class="ub-back" data-back>Back</button>' : ''}
      <div class="ub-doc">
        <header class="ub-doc-head">
          <h1 class="ub-title${list.organizer === me ? ' is-editable' : ''}" title="${list.organizer === me ? 'Double-click to rename' : ''}">${esc(list.title || 'List')}</h1>
          <div class="block-list-tools" data-list-tools></div>
        </header>
        <div data-block-root></div>
      </div>`;
    editorEl.querySelector('[data-back]')?.addEventListener('click', () => openGroup(selectedGroupId));
    const title = editorEl.querySelector('.ub-title');
    if (title && list.organizer === me) {
      title.addEventListener('dblclick', () => beginRename(list, title));
    }
    title?.addEventListener('click', () => {
      if (!itemScopeId) return;
      openDetails('', '');
    });
    paintMeta(list);
    const mount = editorEl.querySelector('[data-block-root]');
    mountBlockCanvas(mount, list, {
      me,
      pinnedTags: pins.tags,
      filterRoot: document.getElementById('listsTagFilter'),
      onChange: applyDetail,
      onError: showError,
      onPinTag: (name, on) => {
        const tag = String(name || '').replace(/^#/, '').toLowerCase();
        const index = pins.tags.indexOf(tag);
        if (on && index < 0) pins.tags.push(tag);
        if (!on && index >= 0) pins.tags.splice(index, 1);
        savePins();
        paintRail();
        mount._blocks?.refreshPins();
      },
      onSelect: (item) => {
        if (!item?.id || item.id === itemScopeId) return;
        openDetails('', item.id);
      },
      onPeople: (item) => openDetails('people', item.id),
      onCalendar: (item) => openDetails('meetings', item.id),
      onItemTags: (item) => openDetails('tags', item.id),
      onListShare: () => openDetails('people', ''),
      onListCalendar: () => openDetails('meetings', ''),
      onListTags: () => openDetails('tags', ''),
      onHideDone: (hidden) => paintDoneToggle(hidden),
      toolsRoot: editorEl.querySelector('[data-list-tools]'),
    });
  }

  let metaGen = 0;
  let calTicket = 0;
  let inspectId = '';

  async function patchOpen(body) {
    if (!detail) return;
    try {
      applyDetail(await apiJson(`/api/lists/${detail.id}`, { method: 'PATCH', body }));
    } catch (err) {
      showError(err.message || 'Could not save');
      paintMeta(detail, true);
    }
  }

  function sharedPeople(list) {
    if (Array.isArray(list?.shared_with)) return list.shared_with;
    if (detail?.id === list?.id && Array.isArray(detail.shared_with)) return detail.shared_with;
    return (list?.participants || [])
      .filter((name) => name && name !== list.organizer)
      .map((name) => ({ username: name, display_name: name }));
  }

  function shareRows(list) {
    return sharedPeople(list).map((row) => {
      if (typeof row === 'string') return { username: row, display_name: row };
      return { username: row.username || '', display_name: row.display_name || row.username || '' };
    }).filter((row) => row.username && row.username !== list.organizer);
  }

  function shareChipLabel(person) {
    if (person.display_name && person.display_name !== person.username) return person.display_name;
    return person.username;
  }

  function shareChipsHtml(people, editable) {
    return people.map((person) => {
      const label = esc(shareChipLabel(person));
      if (!editable) return `<span class="collab-tag-chip">${label}</span>`;
      return `<button type="button" class="collab-tag-chip" data-remove-user="${esc(person.username)}" aria-label="Remove ${esc(person.username)}">${label}<span aria-hidden="true">×</span></button>`;
    }).join('');
  }

  function shareEditorHtml(list, editable) {
    const people = shareRows(list);
    const chips = shareChipsHtml(people, editable);
    const empty = people.length ? '' : '<p class="collab-hint" data-share-empty>No one else yet</p>';
    if (!editable) {
      return `<section class="lists-meta-block"><h3>Shared with</h3><div class="collab-tag-chips">${chips}</div>${empty}</section>`;
    }
    return `<section class="lists-meta-block" data-share-picker>
        <h3>Shared with</h3>
        <div class="collab-tag-chips" data-share-chips>${chips}</div>
        ${empty}
        <div class="lists-share-add">
          <input class="input input-bordered input-sm" data-share-user placeholder="Type a username" autocomplete="off" aria-label="Username to share with">
          <button type="button" class="btn btn-primary btn-sm" data-share-add>Add</button>
        </div>
        <div class="collab-tag-suggest" data-share-suggest hidden></div>
        <p class="collab-hint lists-share-error" data-share-error hidden></p>
      </section>`;
  }

  function wireShareEditor(body, onCommit) {
    wireUserSearch(body, {
      input: '[data-share-user]',
      suggest: '[data-share-suggest]',
      error: '[data-share-error]',
      add: '[data-share-add]',
      chips: '[data-share-chips]',
      remove: 'data-remove-user',
      emptyHtml: '<p class="collab-hint" data-share-empty>No one else yet</p>',
    }, onCommit);
  }

  function wireUserSearch(scope, sel, onCommit) {
    const input = scope.querySelector(sel.input);
    const suggest = scope.querySelector(sel.suggest);
    const errEl = scope.querySelector(sel.error);
    if (!input || !suggest) return;
    let timer = 0;
    let rows = [];
    let active = 0;

    const setError = (message) => {
      if (!errEl) return;
      errEl.hidden = !message;
      errEl.textContent = message || '';
    };
    const listed = () => [...scope.querySelectorAll(`[${sel.remove}]`)].map((el) => el.getAttribute(sel.remove)).filter(Boolean);
    const taken = () => {
      const names = listed();
      if (!sel.keep) return names;
      scope.querySelectorAll(`[${sel.keep}]`).forEach((el) => {
        const name = el.getAttribute(sel.keep);
        if (name) names.push(name);
      });
      return names;
    };
    const paintSuggest = () => {
      if (!rows.length) {
        suggest.hidden = true;
        suggest.innerHTML = '';
        return;
      }
      if (active >= rows.length) active = 0;
      suggest.hidden = false;
      suggest.innerHTML = rows.map((user, index) => {
        const label = user.display_name && user.display_name !== user.username
          ? `${esc(user.display_name)} (@${esc(user.username)})`
          : esc(user.username);
        return `<button type="button" class="${index === active ? 'is-active' : ''}" data-pick-user="${esc(user.username)}">${label}</button>`;
      }).join('');
    };
    const commit = async (names) => {
      const keep = document.activeElement === input;
      input.blur();
      try {
        if (onCommit) await onCommit(names);
        else await patchOpen({ participants: names });
      } catch (err) {
        setError(err.message || 'Could not save');
        return;
      }
      if (keep) scope.querySelector(sel.input)?.focus();
    };
    const addUser = async (user) => {
      const blockSelf = sel.blockSelf !== false && user?.username === me;
      if (!user?.username || blockSelf) {
        setError(blockSelf ? 'That is you' : 'No user with that name');
        return;
      }
      const names = taken();
      if (names.some((name) => name.toLowerCase() === user.username.toLowerCase())) {
        input.value = '';
        rows = [];
        paintSuggest();
        setError('');
        return;
      }
      input.value = '';
      rows = [];
      paintSuggest();
      setError('');
      await commit([...names, user.username]);
    };
    const lookup = async (query, pickExact) => {
      if (query.length < 2) {
        rows = [];
        paintSuggest();
        if (pickExact) setError('Type at least 2 letters');
        return;
      }
      let users = [];
      try {
        const data = await apiJson(`/api/users/search?q=${encodeURIComponent(query)}`);
        users = data.users || [];
      } catch (err) {
        setError(err.message || 'Could not look up that user');
        return;
      }
      const exact = users.find((user) => user.username.toLowerCase() === query.toLowerCase());
      if (pickExact) {
        const chosen = exact || (users.length === 1 ? users[0] : null);
        if (!chosen) {
          rows = users.filter((user) => sel.blockSelf === false || user.username !== me).slice(0, 8);
          active = 0;
          paintSuggest();
          setError(rows.length ? 'Choose a name from the list' : 'No user with that name');
          return;
        }
        await addUser(chosen);
        return;
      }
      const have = taken();
      rows = users.filter((user) => (sel.blockSelf === false || user.username !== me) && !have.some((name) => name.toLowerCase() === user.username.toLowerCase())).slice(0, 8);
      active = Math.max(0, rows.findIndex((user) => user.username.toLowerCase() === query.toLowerCase()));
      paintSuggest();
    };

    input.addEventListener('input', () => {
      setError('');
      const query = input.value.trim();
      clearTimeout(timer);
      if (query.length < 2) {
        rows = [];
        paintSuggest();
        return;
      }
      timer = setTimeout(() => { lookup(query, false); }, 200);
    });
    input.addEventListener('keydown', (event) => {
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && rows.length) {
        event.preventDefault();
        active = (active + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
        paintSuggest();
        return;
      }
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (!suggest.hidden && rows.length) {
        addUser(rows[active] || rows[0]);
        return;
      }
      lookup(input.value.trim(), true);
    });
    scope.querySelector(sel.add)?.addEventListener('click', () => {
      if (!suggest.hidden && rows.length) {
        const typed = input.value.trim().toLowerCase();
        const exact = rows.find((user) => user.username.toLowerCase() === typed);
        addUser(exact || rows[active] || rows[0]);
        return;
      }
      lookup(input.value.trim(), true);
    });
    suggest.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-pick-user]');
      if (!btn) return;
      const user = rows.find((row) => row.username === btn.dataset.pickUser);
      if (user) addUser(user);
    });
    scope.querySelector(sel.chips)?.addEventListener('click', (event) => {
      const btn = event.target.closest(`[${sel.remove}]`);
      if (!btn) return;
      const name = btn.getAttribute(sel.remove);
      btn.remove();
      if (document.activeElement === btn) btn.blur();
      const names = listed().filter((item) => item !== name);
      if (sel.emptyHtml && !names.length && !scope.querySelector('[data-share-empty]')) {
        scope.querySelector(sel.chips)?.insertAdjacentHTML('afterend', sel.emptyHtml);
      }
      commit(names);
    });
  }

  function lockEditor(list) {
    if (!editorEl || !list) return;
    const full = list.can_edit !== false;
    const some = (list.items || []).some((item) => item.can_edit);
    editorEl.classList.toggle('is-locked', !full && !some);
    editorEl.classList.toggle('is-item-locked', !full && some);
  }

  function peopleEditorHtml(title, people, editable) {
    const rows = (people || []).map((row) => (
      typeof row === 'string' ? { username: row, display_name: row } : row
    )).filter((row) => row.username);
    const chips = shareChipsHtml(rows, editable);
    const empty = rows.length ? '' : '<p class="collab-hint" data-share-empty>No one else yet</p>';
    if (!editable) {
      return `<section class="lists-meta-block"><h3>${esc(title)}</h3><div class="collab-tag-chips">${chips}</div>${empty}</section>`;
    }
    return `<section class="lists-meta-block" data-share-picker>
        <h3>${esc(title)}</h3>
        <div class="collab-tag-chips" data-share-chips>${chips}</div>
        ${empty}
        <div class="lists-share-add">
          <input class="input input-bordered input-sm" data-share-user placeholder="Type a username" autocomplete="off" aria-label="Username to invite">
          <button type="button" class="btn btn-primary btn-sm" data-share-add>Add</button>
        </div>
        <div class="collab-tag-suggest" data-share-suggest hidden></div>
        <p class="collab-hint lists-share-error" data-share-error hidden></p>
      </section>`;
  }

  function localInput(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  const REPEAT_DAYS = [['SU', 'Sun'], ['MO', 'Mon'], ['TU', 'Tue'], ['WE', 'Wed'], ['TH', 'Thu'], ['FR', 'Fri'], ['SA', 'Sat']];
  const REPEAT_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const REPEAT_NTH = [[1, 'first'], [2, 'second'], [3, 'third'], [4, 'fourth'], [-1, 'last']];

  function repeatOptions(rows, selected) {
    return rows.map(([value, label]) => (
      `<option value="${value}" ${String(selected) === String(value) ? 'selected' : ''}>${label}</option>`
    )).join('');
  }

  function scheduleFieldsHtml() {
    const start = new Date(Date.now() + 60 * 60 * 1000);
    start.setMinutes(0, 0, 0);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const startCode = REPEAT_DAYS[start.getDay()][0];
    const month = start.getMonth() + 1;
    const monthDay = start.getDate();
    const months = REPEAT_MONTHS.map((name, index) => (
      `<option value="${index + 1}" ${index + 1 === month ? 'selected' : ''}>${name}</option>`
    )).join('');
    const days = repeatOptions(REPEAT_DAYS, startCode);
    const nth = repeatOptions(REPEAT_NTH, 1);
    return `<form class="lists-cal-form" data-cal-form>
        <p class="collab-hint" data-cal-target hidden></p>
        <input class="input input-bordered input-sm" data-cal-title placeholder="Title" aria-label="Title" required>
        <label>Starts <input class="input input-bordered input-sm" type="datetime-local" data-cal-start value="${localInput(start)}" required></label>
        <label>Ends <input class="input input-bordered input-sm" type="datetime-local" data-cal-end value="${localInput(end)}" required></label>
        <label>Repeat
          <select class="select select-bordered select-sm" data-repeat>
            <option value="none">Does not repeat</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
            <option value="yearly">Yearly</option>
          </select>
        </label>
        <div data-repeat-daily hidden>
          <label class="lists-cal-line"><input type="radio" name="daily-mode" value="every" checked> Every <input class="lists-cal-num" type="number" min="1" max="99" value="1" data-daily-n> day(s)</label>
          <label class="lists-cal-line"><input type="radio" name="daily-mode" value="weekday"> Every weekday</label>
        </div>
        <div data-repeat-weekly hidden>
          <label class="lists-cal-line">Every <input class="lists-cal-num" type="number" min="1" max="99" value="1" data-week-n> week(s) on</label>
          <div class="lists-cal-days">${REPEAT_DAYS.map(([code, label]) => (
            `<button type="button" data-day="${code}" aria-pressed="${code === startCode ? 'true' : 'false'}">${label}</button>`
          )).join('')}</div>
          <div class="lists-cal-presets">
            <button type="button" data-week-preset="weekdays">Weekdays</button>
            <button type="button" data-week-preset="weekends">Weekends</button>
          </div>
        </div>
        <div data-repeat-monthly hidden>
          <label class="lists-cal-line"><input type="radio" name="month-mode" value="day" checked> Day <input class="lists-cal-num" type="number" min="1" max="31" value="${monthDay}" data-month-day> of every <input class="lists-cal-num" type="number" min="1" max="99" value="1" data-month-n> month(s)</label>
          <label class="lists-cal-line"><input type="radio" name="month-mode" value="nth"> The <select class="select select-bordered select-sm" data-nth>${nth}</select> <select class="select select-bordered select-sm" data-nth-day>${days}</select> of every <input class="lists-cal-num" type="number" min="1" max="99" value="1" data-month-nth-n> month(s)</label>
        </div>
        <div data-repeat-yearly hidden>
          <label class="lists-cal-line">Every <input class="lists-cal-num" type="number" min="1" max="99" value="1" data-year-n> year(s)</label>
          <label class="lists-cal-line"><input type="radio" name="year-mode" value="day" checked> On <select class="select select-bordered select-sm" data-year-month>${months}</select> <input class="lists-cal-num" type="number" min="1" max="31" value="${monthDay}" data-year-day></label>
          <label class="lists-cal-line"><input type="radio" name="year-mode" value="nth"> The <select class="select select-bordered select-sm" data-year-nth>${nth}</select> <select class="select select-bordered select-sm" data-year-nth-day>${days}</select> of <select class="select select-bordered select-sm" data-year-nth-month>${months}</select></label>
        </div>
        <fieldset data-repeat-end hidden>
          <label class="lists-cal-line"><input type="radio" name="repeat-end" value="never" checked> No end date</label>
          <label class="lists-cal-line"><input type="radio" name="repeat-end" value="count"> After <input class="lists-cal-num" type="number" min="1" max="500" value="10" data-end-count aria-label="Number of occurrences"> occurrences</label>
          <label class="lists-cal-line"><input type="radio" name="repeat-end" value="until"> On <input class="input input-bordered input-sm" type="date" data-end-until></label>
        </fieldset>
        <label class="lists-cal-line"><input type="checkbox" data-cal-meet checked> <span>Meeting</span></label>
        <button type="submit" class="btn btn-primary btn-sm">Schedule</button>
        <p class="collab-hint lists-share-error" data-cal-error hidden></p>
      </form>`;
  }

  function showRepeatPanels(form) {
    const value = form.querySelector('[data-repeat]')?.value || 'none';
    form.querySelector('[data-repeat-daily]').hidden = value !== 'daily';
    form.querySelector('[data-repeat-weekly]').hidden = value !== 'weekly';
    form.querySelector('[data-repeat-monthly]').hidden = value !== 'monthly';
    form.querySelector('[data-repeat-yearly]').hidden = value !== 'yearly';
    form.querySelector('[data-repeat-end]').hidden = value === 'none';
    if (value === 'weekly' && !form.querySelector('[data-day][aria-pressed="true"]')) {
      const start = new Date(form.querySelector('[data-cal-start]').value);
      const code = REPEAT_DAYS[Number.isNaN(start.getTime()) ? 1 : start.getDay()][0];
      form.querySelector(`[data-day="${code}"]`)?.setAttribute('aria-pressed', 'true');
    }
  }

  function readRepeat(form) {
    const freq = form.querySelector('[data-repeat]').value;
    if (freq === 'none') return { freq: 'none' };
    const spec = {
      freq,
      end: form.querySelector('input[name="repeat-end"]:checked')?.value || 'never',
      count: Math.min(500, Math.max(1, Number(form.querySelector('[data-end-count]').value) || 10)),
      until: form.querySelector('[data-end-until]').value,
    };
    if (freq === 'daily') {
      spec.daily_mode = form.querySelector('input[name="daily-mode"]:checked')?.value || 'every';
      spec.interval = Number(form.querySelector('[data-daily-n]').value || 1);
    } else if (freq === 'weekly') {
      spec.interval = Number(form.querySelector('[data-week-n]').value || 1);
      spec.by_day = [...form.querySelectorAll('[data-day][aria-pressed="true"]')].map((el) => el.dataset.day);
    } else if (freq === 'monthly') {
      spec.monthly_mode = form.querySelector('input[name="month-mode"]:checked')?.value || 'day';
      spec.interval = Number(form.querySelector(spec.monthly_mode === 'nth' ? '[data-month-nth-n]' : '[data-month-n]').value || 1);
      spec.month_day = Number(form.querySelector('[data-month-day]').value || 1);
      spec.nth = Number(form.querySelector('[data-nth]').value || 1);
      spec.nth_day = form.querySelector('[data-nth-day]').value;
    } else if (freq === 'yearly') {
      spec.interval = Number(form.querySelector('[data-year-n]').value || 1);
      spec.yearly_mode = form.querySelector('input[name="year-mode"]:checked')?.value || 'day';
      spec.year_month = Number(form.querySelector(spec.yearly_mode === 'nth' ? '[data-year-nth-month]' : '[data-year-month]').value || 1);
      spec.month_day = Number(form.querySelector('[data-year-day]').value || 1);
      spec.nth = Number(form.querySelector('[data-year-nth]').value || 1);
      spec.nth_day = form.querySelector('[data-year-nth-day]').value;
    }
    return spec;
  }

  function wireSchedule(container, listId) {
    const form = container.querySelector('[data-cal-form]');
    if (!form || form.dataset.wired) return;
    form.dataset.wired = '1';
    form.querySelector('[data-repeat]')?.addEventListener('change', () => showRepeatPanels(form));
    form.querySelector('[data-end-count]')?.addEventListener('focus', () => {
      const radio = form.querySelector('input[name="repeat-end"][value="count"]');
      if (radio) radio.checked = true;
    });
    form.querySelector('[data-end-until]')?.addEventListener('focus', () => {
      const radio = form.querySelector('input[name="repeat-end"][value="until"]');
      if (radio) radio.checked = true;
    });
    form.querySelectorAll('[data-day]').forEach((button) => {
      button.addEventListener('click', () => {
        button.setAttribute('aria-pressed', button.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
      });
    });
    form.querySelectorAll('[data-week-preset]').forEach((button) => {
      button.addEventListener('click', () => {
        const days = button.dataset.weekPreset === 'weekends'
          ? ['SA', 'SU']
          : ['MO', 'TU', 'WE', 'TH', 'FR'];
        form.querySelectorAll('[data-day]').forEach((day) => {
          day.setAttribute('aria-pressed', days.includes(day.dataset.day) ? 'true' : 'false');
        });
      });
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const errEl = form.querySelector('[data-cal-error]');
      const title = form.querySelector('[data-cal-title]').value.trim();
      const starts = new Date(form.querySelector('[data-cal-start]').value);
      const ends = new Date(form.querySelector('[data-cal-end]').value);
      const itemId = form.dataset.itemId || '';
      if (!title || Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime())) return;
      if (detail?.can_edit === false && !itemId) {
        errEl.hidden = false;
        errEl.textContent = 'Open an item to schedule it.';
        return;
      }
      try {
        const base = form.dataset.calBase || `/api/lists/${listId}`;
        await apiJson(`${base}/events`, {
          method: 'POST',
          body: {
            title,
            starts_at: starts.toISOString(),
            ends_at: ends.toISOString(),
            item_id: itemId,
            meet: Boolean(form.querySelector('[data-cal-meet]')?.checked),
            repeat: readRepeat(form),
          },
        });
        form.querySelector('[data-cal-title]').value = '';
        if (errEl) errEl.hidden = true;
        if (listId) await refreshDetail();
        else {
          groupDetail = null;
          paintDetails(true);
        }
      } catch (err) {
        if (errEl) {
          errEl.hidden = false;
          errEl.textContent = err.message || 'Could not schedule';
        }
      }
    });
  }

  function pointScheduleAt(item) {
    const form = document.querySelector('#listsMetaBody [data-cal-form]');
    const note = form?.querySelector('[data-cal-target]');
    if (!form || !note) return;
    const onItem = Boolean(item) && (item.can_edit ?? item.canEdit) !== false;
    form.dataset.itemId = onItem ? item.id : '';
    note.hidden = !onItem;
    const title = String(item?.content || item?.text || '').split('\n')[0].slice(0, 80);
    note.textContent = title ? `On this item: ${title}` : 'On this item';
  }

  function personBits(person) {
    if (!person) return { username: '', label: '' };
    if (typeof person === 'string') return { username: person, label: person };
    const username = person.username || '';
    const label = person.display_name && person.display_name !== username ? person.display_name : username;
    return { username, label };
  }

  function whenLabel(start, end) {
    if (!start) return '';
    const a = new Date(start);
    if (Number.isNaN(a.getTime())) return String(start);
    const date = a.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const time = (value) => value.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (!end) return `${date}, ${time(a)}`;
    const b = new Date(end);
    if (Number.isNaN(b.getTime())) return `${date}, ${time(a)}`;
    if (a.toDateString() === b.toDateString()) return `${date}, ${time(a)} – ${time(b)}`;
    const endDate = b.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    return `${date}, ${time(a)} – ${endDate}, ${time(b)}`;
  }

  function eventPeopleHtml(card) {
    const manage = Boolean(card.can_manage && card.id);
    return (card.people || []).map((person) => {
      const bits = personBits(person);
      if (!bits.username) return '';
      const label = esc(bits.label);
      const organizer = bits.username.toLowerCase() === String(card.organizer || '').toLowerCase();
      if (!manage || organizer) {
        const keep = organizer ? ` data-cal-keep="${esc(bits.username)}"` : '';
        return `<span class="collab-tag-chip"${keep}>${label}</span>`;
      }
      return `<button type="button" class="collab-tag-chip" data-cal-remove="${esc(bits.username)}" aria-label="Remove ${esc(bits.username)}">${label}<span aria-hidden="true">×</span></button>`;
    }).join('');
  }

  function previewItems(items, itemId) {
    const rows = items || [];
    if (!itemId) return rows;
    const start = rows.findIndex((row) => row.id === itemId);
    if (start < 0) return [];
    const base = Number(rows[start].depth) || 0;
    const chosen = [rows[start]];
    for (let i = start + 1; i < rows.length; i += 1) {
      if ((Number(rows[i].depth) || 0) <= base) break;
      chosen.push(rows[i]);
    }
    return chosen;
  }

  function previewHtml(itemId) {
    const rows = previewItems(detail?.items || [], itemId).slice(0, 40);
    if (!rows.length) return '';
    const base = Number(rows[0].depth) || 0;
    return `<ul class="lists-cal-preview">${rows.map((item) => {
      const depth = Math.max(0, (Number(item.depth) || 0) - base);
      const box = item.kind === 'checkbox' || !item.kind
        ? `<span class="lists-cal-box${item.done ? ' is-on' : ''}" aria-hidden="true"></span>`
        : '';
      const text = esc(String(item.text || '').split('\n')[0]);
      return `<li style="--d:${depth}">${box}<span>${text}</span></li>`;
    }).join('')}</ul>`;
  }

  function paintCalPreviews(root) {
    (root || document).querySelectorAll('[data-cal-preview]').forEach((slot) => {
      slot.innerHTML = previewHtml(slot.dataset.itemId || '');
    });
  }

  function eventCardHtml(card) {
    const join = card.join ? `<a href="${esc(card.join)}">Join</a>` : '';
    const repeat = card.repeat_label ? `<span class="lists-cal-repeat">${esc(card.repeat_label)}</span>` : '';
    const resend = card.can_manage && card.id
      ? `<button type="button" class="btn btn-ghost btn-xs" data-resend-invite="${esc(card.id)}">Resend invite</button>`
      : '';
    const remove = card.can_manage && card.id
      ? `<button type="button" class="btn btn-ghost btn-xs lists-cal-remove" data-cancel-event="${esc(card.id)}">Remove</button>`
      : '';
    const add = card.can_manage && card.id ? `
        <div class="lists-share-add">
          <input class="input input-bordered input-sm" data-cal-user placeholder="Add a person" autocomplete="off" aria-label="Add a person to ${esc(card.title || 'event')}">
          <button type="button" class="btn btn-primary btn-sm" data-cal-add>Add</button>
        </div>
        <div class="collab-tag-suggest" data-cal-suggest hidden></div>
        <p class="collab-hint lists-share-error" data-cal-error hidden></p>
        <p class="collab-hint" data-cal-note hidden></p>` : '';
    return `<article class="lists-cal-card" data-cal-card data-event-id="${esc(card.id || '')}">
        <time class="lists-cal-when">${esc(whenLabel(card.starts_at, card.ends_at))}</time>
        <div class="lists-cal-titleline"><div class="lists-cal-title">${esc(card.title || 'Event')}${repeat}${join}</div><span class="lists-cal-actions">${resend}${remove}</span></div>
        <div class="collab-tag-chips" data-cal-chips>${eventPeopleHtml(card)}</div>
        ${add}
      </article>`;
  }

  function paintCalendar(body, data, base = '') {
    const slot = body.querySelector('[data-cal-body]');
    if (!slot) return;
    const api = base || `/api/lists/${detail?.id || ''}`;
    const reload = () => paintDetails(true);
    const cards = data.cards || [];
    slot.innerHTML = cards.length
      ? cards.map(eventCardHtml).join('')
      : '<p class="collab-hint">No meetings yet.</p>';
    slot.querySelectorAll('[data-cal-card]').forEach((card) => {
      const eventId = card.dataset.eventId;
      if (!eventId || !card.querySelector('[data-cal-user]')) return;
      wireUserSearch(card, {
        input: '[data-cal-user]',
        suggest: '[data-cal-suggest]',
        error: '[data-cal-error]',
        add: '[data-cal-add]',
        chips: '[data-cal-chips]',
        remove: 'data-cal-remove',
        keep: 'data-cal-keep',
        blockSelf: false,
      }, async (names) => {
        const keepName = String(card.querySelector('[data-cal-keep]')?.getAttribute('data-cal-keep') || '');
        const guests = names.filter((name) => name.toLowerCase() !== keepName.toLowerCase());
        try {
          await apiJson(`${api}/events/${eventId}`, {
            method: 'PATCH',
            body: { participants: guests },
          });
        } catch (err) {
          showError(err.message || 'Could not update people');
        }
        reload();
      });
    });
    slot.querySelectorAll('[data-resend-invite]').forEach((button) => {
      button.addEventListener('click', async () => {
        const card = button.closest('[data-cal-card]');
        const note = card?.querySelector('[data-cal-note]');
        button.disabled = true;
        try {
          const data = await apiJson(`${api}/events/${button.dataset.resendInvite}/invite`, { method: 'POST', body: {} });
          const sent = data.emailed || [];
          const failed = data.failed || [];
          if (note) {
            note.hidden = false;
            if (sent.length && !failed.length) note.textContent = `Invite sent to ${sent.join(', ')}`;
            else if (sent.length) note.textContent = `Sent to ${sent.join(', ')}. Not sent to ${failed.join(', ')}.`;
            else note.textContent = data.error || 'Invite was not sent';
          }
        } catch (err) {
          if (note) {
            note.hidden = false;
            note.textContent = err.message || 'Invite was not sent';
          }
        } finally {
          button.disabled = false;
        }
      });
    });
    slot.querySelectorAll('[data-cancel-event]').forEach((button) => {
      button.addEventListener('click', async () => {
        const card = button.closest('[data-cal-card]');
        calTicket += 1;
        card?.remove();
        if (!slot.querySelector('[data-cal-card]')) {
          slot.innerHTML = '<p class="collab-hint">No meetings yet.</p>';
        }
        try {
          await apiJson(`${api}/events/${button.dataset.cancelEvent}`, { method: 'DELETE' });
          if (detail?.id) await refreshDetail();
          reload();
        } catch (err) {
          showError(err.message || 'Could not remove the event');
          reload();
        }
      });
    });
  }

  async function loadCalendar(listId, body) {
    if (!body?.querySelector('[data-cal-body]')) return;
    const ticket = ++calTicket;
    try {
      const data = await apiJson(`/api/lists/${listId}/calendar`);
      if (ticket !== calTicket || body.dataset.listId !== listId) return;
      paintCalendar(body, data);
    } catch (err) {
      if (ticket !== calTicket || body.dataset.listId !== listId) return;
      const slot = body.querySelector('[data-cal-body]');
      if (!slot) return;
      const message = err.message === 'Forbidden'
        ? 'Only invited people can see these calendars.'
        : (err.message || 'Calendars unavailable');
      slot.innerHTML = `<p class="collab-hint">${esc(message)}</p>`;
    }
  }

  function calendarBlock(list) {
    const canSchedule = list.can_edit !== false || (list.items || []).some((item) => item.can_edit);
    const form = canSchedule ? scheduleFieldsHtml() : '';
    const note = canSchedule && list.can_edit === false
      ? '<p class="collab-hint">Open an item, then schedule it here.</p>'
      : '';
    return `<section class="lists-meta-block" data-cal>
        <h3>Calendars</h3>
        <p class="collab-hint">Meetings scheduled on this list.</p>
        <div data-cal-body><p class="collab-hint">Loading calendars…</p></div>
        ${note}
        ${form}
      </section>`;
  }

  function uniquePeople(rows) {
    const seen = new Set();
    const out = [];
    namedPeople(rows).forEach((person) => {
      const key = person.username.toLowerCase();
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(person);
    });
    return out;
  }

  function currentItem() {
    if (!detail || !itemScopeId) return null;
    return (detail.items || []).find((row) => row.id === itemScopeId) || null;
  }

  function summaryPeople() {
    const item = currentItem();
    if (item) return uniquePeople(item.members);
    if (detail && activeListId) {
      const extra = (detail.items || []).flatMap((row) => row.members || []);
      return uniquePeople([...shareRows(detail), ...extra]);
    }
    if (groupDetail && !activeListId) {
      const extra = (groupDetail.lists || []).flatMap((row) => row.shared_with || []);
      return uniquePeople([...(groupDetail.participants || []), ...extra]);
    }
    return [];
  }

  function detailsTyping() {
    const body = document.getElementById('listsMetaBody');
    const active = document.activeElement;
    return Boolean(body?.contains(active) && active.matches('input, textarea, select'));
  }

  function detailsHead(kind, title, lead) {
    return `<p class="lists-meta-kicker">${esc(kind)}</p>
      <h2 class="lists-meta-title">${esc(title)}</h2>
      <p class="lists-share-lead">${esc(lead)}</p>`;
  }

  function focusDetails(body) {
    if (!detailFocus) return;
    body.querySelector(`#share-${detailFocus}`)?.scrollIntoView({ block: 'start' });
    detailFocus = '';
  }

  async function paintDetails(force = false) {
    const body = document.getElementById('listsMetaBody');
    if (!body) return;
    if (!force && detailsTyping()) return;
    const gen = ++detailGen;
    const item = currentItem();
    if (item && detail) {
      await paintItemDetails(body, gen, item);
      return;
    }
    if (detail && activeListId) {
      await paintListDetails(body, gen);
      return;
    }
    if (selectedGroupId && selectedGroupId !== '__all__') {
      await paintGroupDetails(body, gen, force);
      return;
    }
    body.innerHTML = '<p class="lists-meta-empty">Select a group, a list, or an item.</p>';
  }

  async function paintListDetails(body, gen) {
    let cards = [];
    try {
      const calendar = await apiJson(`/api/lists/${detail.id}/calendar`);
      if (gen !== detailGen) return;
      cards = (calendar.cards || []).filter((card) => !card.item_id);
    } catch { /* meetings stay empty */ }
    if (gen !== detailGen) return;
    const mine = detail.organizer === me;
    const organizer = { username: detail.organizer, display_name: detail.organizer };
    body.innerHTML = `${detailsHead('This list', detail.title || 'List', 'People here can open this whole list.')}
      ${peopleBlock(shareRows(detail), mine, organizer)}
      ${accessHtml(detail)}
      ${tagsBlock(detail.tags, mine)}
      ${meetingsBlock(mine || detail.can_edit !== false)}`;
    if (mine) {
      wireShareEditor(body);
      wireAccess(body);
      hydrateTagPicker(body, detail.tag_ids || (detail.tags || []).map((tag) => tag.id), {
        onChange: (ids) => patchOpen({ tag_ids: ids }),
      }).catch(() => {});
    }
    const form = body.querySelector('[data-cal-form]');
    if (form) form.dataset.calBase = `/api/lists/${detail.id}`;
    paintCalendar(body, { cards }, `/api/lists/${detail.id}`);
    wireSchedule(body, detail.id);
    focusDetails(body);
  }

  async function paintItemDetails(body, gen, item) {
    let cards = [];
    try {
      const calendar = await apiJson(`/api/lists/${detail.id}/calendar`);
      if (gen !== detailGen) return;
      cards = (calendar.cards || []).filter((card) => card.item_id === item.id);
    } catch { /* meetings stay empty */ }
    if (gen !== detailGen) return;
    const title = String(item.content || item.text || 'Item').split('\n')[0];
    const listPeople = shareRows(detail).map((person) => shareChipLabel(person));
    const also = listPeople.length
      ? `<p class="collab-hint">This list is also shared with ${esc(listPeople.join(', '))}.</p>`
      : '';
    const editable = item.can_edit !== false;
    body.innerHTML = `${detailsHead('This item', title, 'People here are invited to this item only.')}
      ${also}
      ${peopleBlock(item.members, editable, null)}
      ${itemTagsHtml(item.labels || item.tags, editable)}
      ${meetingsBlock(editable)}`;
    if (editable) {
      wireShareEditor(body, async (names) => {
        applyDetail(await apiJson(`/api/lists/${detail.id}/items/${item.id}/members`, {
          method: 'PATCH',
          body: { participants: names },
        }));
      });
      wireItemTags(body, item.labels || item.tags);
    }
    const form = body.querySelector('[data-cal-form]');
    if (form) {
      form.dataset.calBase = `/api/lists/${detail.id}`;
      form.dataset.itemId = item.id;
    }
    paintCalendar(body, { cards }, `/api/lists/${detail.id}`);
    wireSchedule(body, detail.id);
    pointScheduleAt(item);
    focusDetails(body);
  }

  async function paintGroupDetails(body, gen, force) {
    let data = !force && groupDetail?.id === selectedGroupId ? groupDetail : null;
    if (!data) {
      const id = selectedGroupId;
      try {
        data = await apiJson(`/api/list-groups/${id}`);
      } catch {
        if (gen === detailGen) {
          body.innerHTML = `${detailsHead('This group', groupName(id), 'People here can open the lists in this group.')}
            <p class="collab-hint">Could not load this group.</p>`;
        }
        return;
      }
      if (gen !== detailGen || selectedGroupId !== id) return;
      groupDetail = data;
    }
    const editable = Boolean(data.can_edit);
    const owner = namedPeople([data.owner])[0] || null;
    body.innerHTML = `${detailsHead('This group', data.name || 'Group', 'People here can open the lists in this group.')}
      ${peopleBlock(data.participants, editable, owner)}
      ${tagsBlock(data.tags, editable)}
      ${meetingsBlock(editable)}`;
    const groupId = data.id;
    if (editable) {
      wireShareEditor(body, async (names) => {
        groupDetail = await apiJson(`/api/list-groups/${groupId}`, { method: 'PATCH', body: { participants: names } });
        paintDetails(true);
      });
      hydrateTagPicker(body, data.tag_ids || (data.tags || []).map((tag) => tag.id), {
        onChange: async (ids) => {
          groupDetail = await apiJson(`/api/list-groups/${groupId}`, { method: 'PATCH', body: { tag_ids: ids } });
          paintDetails(true);
        },
      }).catch(() => {});
    }
    const form = body.querySelector('[data-cal-form]');
    if (form) form.dataset.calBase = `/api/list-groups/${groupId}`;
    paintCalendar(body, { cards: data.cards || [] }, `/api/list-groups/${groupId}`);
    wireSchedule(body, '');
    focusDetails(body);
  }

  function paintSummary() {
    paintDetails(false);
  }

  function paintMeta(_list, force = false) {
    paintDetails(Boolean(force));
  }

  function rememberGroup(id) {
    if (!id || id === '__all__') return;
    const gen = groupDetailGen;
    apiJson(`/api/list-groups/${id}`).then((data) => {
      if (gen !== groupDetailGen || selectedGroupId !== id) return;
      groupDetail = data;
      if (!activeListId) paintSummary();
    }).catch(() => {});
  }

  function beginRename(list, el) {
    if (!list || list.organizer !== me || !el || renameLock) return;
    renameLock = true;
    const input = document.createElement('input');
    input.className = el.classList.contains('ub-title') ? 'ub-title-input' : 'ub-rename';
    input.value = list.title || '';
    input.setAttribute('aria-label', 'List name');
    input.dataset.renaming = '1';
    el.replaceWith(input);
    input.focus();
    input.select();
    let closed = false;
    const finish = async (save) => {
      if (closed) return;
      closed = true;
      const name = input.value.trim();
      if (!save || !name || name === (list.title || '')) {
        if (input.isConnected) input.replaceWith(el);
        renameLock = false;
        return;
      }
      try {
        const next = await apiJson(`/api/lists/${list.id}`, { method: 'PATCH', body: { title: name } });
        if (input.isConnected) input.replaceWith(el);
        if (el.classList.contains('ub-title')) el.textContent = next.title || name;
        renameLock = false;
        applyDetail(next);
      } catch (err) {
        if (input.isConnected) input.replaceWith(el);
        renameLock = false;
        showError(err.message || 'Could not rename');
      }
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  }

  function focusIn(selector) {
    setMetaCollapsed(false);
    const node = document.querySelector(selector);
    node?.scrollIntoView({ block: 'nearest' });
    return node;
  }

  function openListShare() {
    openDetails('people', '');
  }

  function openListCalendar() {
    openDetails('meetings', '');
  }

  function openItemCalendar(item) {
    openDetails('meetings', item?.id || '');
  }

  async function refreshDetail() {
    if (!detail?.id) return;
    try {
      applyDetail(await apiJson(`/api/lists/${detail.id}`));
    } catch { /* the calendar reload still runs */ }
  }

  function openInspector(item) {
    const slot = document.getElementById('listsItemDetails');
    if (!slot || !item || !detail) return;
    const fresh = (detail.items || []).find((row) => row.id === item.id) || item;
    inspectId = fresh.id;
    setMetaCollapsed(false);
    const when = (stamp) => (stamp ? new Date(stamp).toLocaleString() : '—');
    slot.hidden = false;
    slot.innerHTML = `
      <section class="lists-meta-block">
        <header><strong>Item</strong><button type="button" data-close-inspector aria-label="Close">✕</button></header>
        <dl>
          <dt>Type</dt><dd>${esc(fresh.type || fresh.kind || '')}</dd>
          <dt>Depth</dt><dd>${fresh.depth ?? 0}</dd>
          <dt>Created</dt><dd>${esc(when(fresh.createdAt || fresh.created_at))}</dd>
          <dt>Updated</dt><dd>${esc(when(fresh.updatedAt || fresh.updated_at))}</dd>
        </dl>
      </section>`;
    slot.querySelector('[data-close-inspector]')?.addEventListener('click', closeInspector);
  }

  async function editOpenList() {
    if (!detail) return;
    const draft = await listDialog(detail);
    if (!draft) return;
    applyDetail(await apiJson(`/api/lists/${detail.id}`, { method: 'PATCH', body: draft }));
  }

  async function deleteOpenList(id) {
    const targetId = id || detail?.id;
    if (!targetId) return;
    const list = listById(targetId) || (detail?.id === targetId ? detail : null);
    const mine = !list?.organizer || list.organizer === me;
    const prompt = mine
      ? 'Delete this list?'
      : 'Remove this list from your lists? You will lose access. The owner keeps it.';
    if (!window.confirm(prompt)) return;
    try {
      await apiJson(`/api/lists/${targetId}`, { method: 'DELETE' });
    } catch (err) {
      showError(err.message || 'Could not delete the list');
      return;
    }
    if (activeListId === targetId) {
      activeListId = '';
      detail = null;
      syncUrl();
      if (isMobile()) setMobileView('group');
      closeInspector();
    }
    await refresh(false);
    paint();
  }

  function applyDetail(next) {
    detailStamp += 1;
    if (next && detail?.id === next.id) {
      if (!Array.isArray(next.shared_with) && Array.isArray(detail.shared_with)) {
        next = { ...next, shared_with: detail.shared_with };
      }
      if (!Array.isArray(next.tags) && Array.isArray(detail.tags)) {
        next = { ...next, tags: detail.tags };
      }
      if (!Array.isArray(next.tag_ids) && Array.isArray(detail.tag_ids)) {
        next = { ...next, tag_ids: detail.tag_ids };
      }
    }
    if (Array.isArray(next.shared_with)) next.share_count = next.shared_with.length;
    if (Array.isArray(next.items)) {
      next.item_share_count = next.items.filter((row) => (row.members || []).length).length;
    }
    detail = next;
    lists = lists.map((row) => (row.id === next.id ? { ...row, ...next, tags: next.tags || row.tags } : row));
    paintCrumbs();
    const renaming = document.activeElement?.classList?.contains('ub-rename')
      || document.activeElement?.classList?.contains('ub-title-input');
    if (!renaming) paintRail();
    const mount = editorEl?.querySelector('[data-block-root]');
    if (mount?._blocks && detail?.id === next.id) {
      const title = editorEl.querySelector('.ub-title');
      if (title) title.textContent = next.title || 'List';
      mount._blocks.setList(next);
      lockEditor(next);
      paintMeta(next);
      refreshInspector(next);
      paintCalPreviews(document.getElementById('listsMetaBody'));
      return;
    }
    paintEditor(next);
  }

  async function openList(id, keepNote = false) {
    itemScopeId = '';
    if (!keepNote && id !== activeListId) noteId = '';
    activeListId = id;
    syncUrl();
    const list = await apiJson(`/api/lists/${id}`);
    bodyEl?.classList.remove('is-group-view');
    if (isMobile()) setMobileView(noteId ? 'note' : 'detail');
    paintCrumbs();
    paintRail();
    paintEditor(list);
  }

  async function openNote(listId, itemId) {
    noteId = itemId;
    noteMode = 'read';
    if (detail?.id !== listId) await openList(listId, true);
    else {
      syncUrl();
      if (isMobile()) setMobileView('note');
      paint();
    }
  }

  function closeInspector() {
    inspectId = '';
    pointScheduleAt(null);
    const slot = document.getElementById('listsItemDetails');
    if (!slot) return;
    slot.hidden = true;
    slot.innerHTML = '';
  }

  function refreshInspector(next) {
    if (!inspectId) return;
    const slot = document.getElementById('listsItemDetails');
    const active = document.activeElement;
    if (slot?.contains(active) && active.matches('input, textarea')) return;
    const fresh = (next?.items || []).find((row) => row.id === inspectId);
    if (!fresh) {
      closeInspector();
      return;
    }
    openInspector(fresh);
  }

  function setMetaCollapsed(collapsed) {
    bodyEl?.classList.toggle('is-meta-collapsed', collapsed);
    try { localStorage.setItem('aird-lists-meta', collapsed ? '0' : '1'); } catch { /* ignore */ }
    const toggle = document.getElementById('listsMetaToggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      toggle.classList.toggle('is-on', !collapsed);
    }
  }

  function paintCrumbs() {
    const nav = document.getElementById('listsCrumbs');
    if (!nav) return;
    if (!detail) {
      nav.innerHTML = `<span>${esc(groupName(selectedGroupId))}</span>`;
      return;
    }
    const gid = detail.group_id || '';
    const canRename = detail.organizer === me;
    nav.innerHTML = `<button type="button" data-crumb-group>${esc(groupName(gid))}</button><span aria-hidden="true">/</span><span${canRename ? ' class="is-editable" title="Double-click to rename" data-crumb-title' : ''}>${esc(detail.title || 'List')}</span>`;
    nav.querySelector('[data-crumb-group]')?.addEventListener('click', () => openGroup(gid));
    nav.querySelector('[data-crumb-title]')?.addEventListener('dblclick', () => beginRename(detail, nav.querySelector('[data-crumb-title]')));
  }

  function namedPeople(rows) {
    return (rows || []).map((row) => {
      if (typeof row === 'string') return { username: row, display_name: row };
      return { username: row.username || '', display_name: row.display_name || row.username || '' };
    }).filter((row) => row.username);
  }

  function peopleBlock(people, editable, fixed) {
    const rows = namedPeople(people);
    const fixedChip = fixed?.username
      ? `<span class="collab-tag-chip">${esc(shareChipLabel(fixed))}</span>`
      : '';
    const chips = `${fixedChip}${shareChipsHtml(rows, editable)}`;
    const empty = rows.length || fixedChip ? '' : '<p class="collab-hint" data-share-empty>No one else yet</p>';
    const add = editable ? `
      <div class="lists-share-add">
        <input class="input input-bordered input-sm" data-share-user placeholder="Type a username" autocomplete="off" aria-label="Username">
        <button type="button" class="btn btn-primary btn-sm" data-share-add>Add</button>
      </div>
      <div class="collab-tag-suggest" data-share-suggest hidden></div>
      <p class="collab-hint lists-share-error" data-share-error hidden></p>` : '';
    return `<section class="lists-share-section" id="share-people"${editable ? ' data-share-picker' : ''}>
      <h2>People</h2>
      <div class="collab-tag-chips" data-share-chips>${chips}</div>
      ${empty}
      ${add}
    </section>`;
  }

  function accessHtml(list) {
    const vis = list.visibility === 'private' ? 'private' : 'public';
    if (list.organizer !== me) {
      const line = vis === 'private' ? 'Only invited people can open this list.' : 'Anyone signed in can open this list.';
      return `<p class="collab-hint">${line}</p>`;
    }
    return `<label class="lists-share-line">Who can open it
        <select class="select select-bordered select-sm" data-meta-vis>
          <option value="public" ${vis === 'public' ? 'selected' : ''}>Anyone signed in</option>
          <option value="private" ${vis === 'private' ? 'selected' : ''}>Only people you invite</option>
        </select>
      </label>
      <label class="collab-check"><input type="checkbox" data-meta-forward ${list.allow_forward ? 'checked' : ''}> Let people this list is shared with share it onward</label>`;
  }

  function wireAccess(root) {
    root.querySelector('[data-meta-vis]')?.addEventListener('change', (event) => {
      patchOpen({ visibility: event.target.value });
    });
    root.querySelector('[data-meta-forward]')?.addEventListener('change', (event) => {
      patchOpen({ allow_forward: event.target.checked });
    });
  }

  function labelNames(tags) {
    return (tags || []).map((tag) => (
      typeof tag === 'string' ? tag : (tag.display_name || tag.name || '')
    )).filter(Boolean);
  }

  function tagsBlock(tags, picker) {
    const chips = labelNames(tags).map((name) => `<span class="collab-tag-chip">${esc(name)}</span>`).join('');
    const body = picker
      ? '<div data-aird-tag></div>'
      : `<div class="collab-tag-chips">${chips || '<p class="collab-hint">No tags</p>'}</div>`;
    return `<section class="lists-share-section" id="share-tags"${picker ? ' data-tag-picker' : ''}>
      <h2>Tags</h2>
      ${body}
    </section>`;
  }

  function itemTagsHtml(labels, editable) {
    const chips = labelNames(labels).map((name) => (
      editable
        ? `<button type="button" class="collab-tag-chip" data-remove-tag="${esc(name)}">${esc(name)}<span aria-hidden="true">×</span></button>`
        : `<span class="collab-tag-chip">${esc(name)}</span>`
    )).join('');
    const add = editable ? `
      <div class="lists-share-add">
        <input class="input input-bordered input-sm" data-item-tag placeholder="Add a tag" aria-label="Tag">
        <button type="button" class="btn btn-primary btn-sm" data-item-tag-add>Add</button>
      </div>` : '';
    return `<section class="lists-share-section" id="share-tags">
      <h2>Tags</h2>
      <div class="collab-tag-chips">${chips || '<p class="collab-hint">No tags</p>'}</div>
      ${add}
    </section>`;
  }

  function wireItemTags(root, labels) {
    const names = labelNames(labels);
    const commit = async (next) => {
      applyDetail(await apiJson(`/api/lists/${detail.id}/items/${itemScopeId}`, {
        method: 'PATCH',
        body: { labels: next },
      }));
    };
    root.querySelectorAll('[data-remove-tag]').forEach((button) => {
      button.addEventListener('click', () => {
        commit(names.filter((name) => name !== button.dataset.removeTag));
      });
    });
    const input = root.querySelector('[data-item-tag]');
    const save = () => {
      const name = input?.value.trim() || '';
      if (!name || names.some((label) => label.toLowerCase() === name.toLowerCase())) {
        if (input) input.value = '';
        return;
      }
      commit([...names, name]);
    };
    root.querySelector('[data-item-tag-add]')?.addEventListener('click', save);
    input?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        save();
      }
    });
  }

  function meetingsBlock(editable) {
    return `<section class="lists-share-section" id="share-meetings">
      <h2>Meetings</h2>
      <p class="lists-share-note">The email and the calendar invite carry the text for this level.</p>
      <div data-cal-body></div>
      ${editable ? scheduleFieldsHtml() : ''}
    </section>`;
  }

  function paint() {
    if (!bodyEl) return;
    bodyEl.classList.toggle('is-mobile', isMobile());
    if (isMobile()) {
      if (noteId && activeListId) setMobileView('note');
      else if (activeListId) setMobileView('detail');
      else if (mobileView !== 'group') setMobileView('lists');
    } else delete bodyEl.dataset.mobileView;
    const groupView = !activeListId && (!isMobile() || mobileView === 'group');
    bodyEl.classList.toggle('is-group-view', groupView);
    paintCrumbs();
    paintRail();
    paintSummary();
    if (groupView) {
      closeInspector();
      paintBoard();
      return;
    }
    const mount = editorEl?.querySelector('[data-block-root]');
    if (activeListId && detail?.id === activeListId) {
      if (!mount?._blocks) paintEditor(detail);
    } else if (!activeListId) paintEditor(null);
  }

  let pendingLiveId = '';
  let pendingBoard = false;
  let liveGen = 0;
  let detailStamp = 0;

  function editorBusy() {
    if (document.body.classList.contains('lists-is-reordering')) return true;
    const el = document.activeElement;
    if (!editorEl || !el || !editorEl.contains(el)) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  async function reloadBoard() {
    const data = await apiJson('/api/lists');
    groups = data.groups || [];
    lists = data.lists || [];
    tagCatalog = data.tag_catalog || [];
    if (boardEl?.querySelector('.is-dragging') || document.body.classList.contains('lists-is-reordering')) {
      pendingBoard = true;
      return;
    }
    pendingBoard = false;
    paintRail();
    paintBoard();
  }

  async function pullOpen(id) {
    const stamp = detailStamp;
    const gen = ++liveGen;
    const list = await apiJson(`/api/lists/${id}`);
    if (gen !== liveGen || activeListId !== id) return;
    if (stamp !== detailStamp) {
      if (editorBusy()) pendingLiveId = id;
      else pullOpen(id).catch(() => {});
      return;
    }
    if (editorBusy()) {
      pendingLiveId = id;
      return;
    }
    pendingLiveId = '';
    applyDetail(list);
  }

  async function applyLive(id) {
    await reloadBoard();
    if (!id || activeListId !== id) return;
    if (editorBusy()) {
      pendingLiveId = id;
      return;
    }
    await pullOpen(id);
  }

  editorEl?.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!pendingLiveId || pendingLiveId !== activeListId || editorBusy()) return;
      const id = pendingLiveId;
      pendingLiveId = '';
      pullOpen(id).catch(() => {});
    }, 0);
  });

  globalThis.AirdChatWS?.subscribe((data) => {
    if (data?.type !== 'collab_update' || data.kind !== 'list') return;
    applyLive(String(data.id || '')).catch(() => {});
  });

  async function refresh(repaint = true) {
    const data = await apiJson('/api/lists');
    groups = data.groups || [];
    lists = data.lists || [];
    tagCatalog = data.tag_catalog || [];
    if (!selectedGroupIdInit) {
      selectedGroupId = groups.length ? groups[0].id : '__all__';
      selectedGroupIdInit = true;
    }
    if (!groups.some((g) => g.id === selectedGroupId) && selectedGroupId && selectedGroupId !== '__all__') {
      selectedGroupId = '__all__';
    }
    if (repaint) {
      paint();
      if (!activeListId) rememberGroup(selectedGroupId);
      if (activeListId) await openList(activeListId).catch(() => {
        activeListId = '';
        detail = null;
        paintEditor(null);
      });
    } else {
      paintRail();
      paintBoard();
    }
  }

  document.getElementById('listsGroupBtn')?.addEventListener('click', () => {
    const button = document.getElementById('listsGroupBtn');
    const input = document.createElement('input');
    input.className = 'list-rename';
    input.placeholder = 'Group name';
    button.replaceWith(input);
    input.focus();
    let closed = false;
    const finish = async (save) => {
      if (closed) return;
      closed = true;
      const name = input.value.trim();
      input.replaceWith(button);
      if (!save || !name) return;
      await apiJson('/api/list-groups', { method: 'POST', body: { name } });
      await refresh();
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') finish(true);
      if (event.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  });

  document.getElementById('listsNewBtn')?.addEventListener('click', async () => {
    const draft = await listDialog();
    if (!draft) return;
    const list = await apiJson('/api/lists', { method: 'POST', body: draft });
    armDraft = true;
    activeListId = list.id;
    detail = list;
    if (list.group_id) selectedGroupId = list.group_id;
    syncUrl();
    await refresh();
    await openList(list.id);
  });

  document.getElementById('listsCollapse')?.addEventListener('click', () => {
    bodyEl?.classList.toggle('is-rail-collapsed');
  });

  try {
    if (localStorage.getItem('aird-lists-meta') === '0') setMetaCollapsed(true);
  } catch { /* ignore */ }

  document.getElementById('listsMetaToggle')?.addEventListener('click', () => {
    setMetaCollapsed(!bodyEl?.classList.contains('is-meta-collapsed'));
  });
  document.getElementById('listsMetaCollapse')?.addEventListener('click', () => {
    setMetaCollapsed(true);
  });

  function popMenu(anchor, rows) {
    document.querySelector('.ub-menu')?.remove();
    const node = document.createElement('div');
    node.className = 'ub-menu';
    node.innerHTML = rows.map((row, index) => `<button type="button" data-i="${index}">${esc(row.label)}</button>`).join('');
    document.body.appendChild(node);
    setTimeout(() => {
      const close = (event) => {
        if (node.contains(event.target)) return;
        node.remove();
        document.removeEventListener('pointerdown', close, true);
      };
      document.addEventListener('pointerdown', close, true);
    }, 0);
    const rect = anchor.getBoundingClientRect();
    node.style.top = `${rect.bottom + 4}px`;
    node.style.left = `${Math.max(8, rect.right - node.offsetWidth)}px`;
    node.querySelectorAll('button').forEach((button) => {
      button.addEventListener('click', () => {
        const row = rows[Number(button.dataset.i)];
        node.remove();
        row?.run();
      });
    });
  }

  document.getElementById('listsHelp')?.addEventListener('click', (event) => {
    event.stopPropagation();
    const existing = document.querySelector('.lists-help-pop');
    if (existing) {
      existing.remove();
      event.currentTarget.setAttribute('aria-expanded', 'false');
      return;
    }
    const pop = document.createElement('div');
    pop.className = 'lists-help-pop';
    pop.innerHTML = `
      <h3>Using a list</h3>
      <ul>
        <li>Double-click the list name, edit it, then press <kbd>Enter</kbd> to save. <kbd>Escape</kbd> cancels.</li>
        <li><kbd>Enter</kbd> adds the next item. <kbd>Shift</kbd>+<kbd>Enter</kbd> stays on the same line.</li>
        <li>Click the mark on a line to switch Checkbox, Bullet, or Text.</li>
        <li><kbd>Tab</kbd> indents. <kbd>Shift</kbd>+<kbd>Tab</kbd> outdents.</li>
        <li><kbd>Alt</kbd>+<kbd>↑</kbd> or <kbd>Alt</kbd>+<kbd>↓</kbd> moves a line.</li>
        <li><kbd>Ctrl</kbd>+<kbd>Enter</kbd> checks a task. On Mac, use <kbd>Cmd</kbd> instead of <kbd>Ctrl</kbd>.</li>
        <li><strong>Find</strong> under the title searches the words in items. Tags are filtered on the left.</li>
        <li><kbd>Ctrl</kbd>+<kbd>K</kbd> jumps to Find. <kbd>Ctrl</kbd>+<kbd>\\</kbd> hides the sidebar.</li>
        <li>The <strong>+</strong> under the items adds a line. Details on the right sets who can open the list and its tags.</li>
      </ul>`;
    document.body.appendChild(pop);
    const rect = event.currentTarget.getBoundingClientRect();
    pop.style.top = `${rect.bottom + 6}px`;
    pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8))}px`;
    event.currentTarget.setAttribute('aria-expanded', 'true');
    setTimeout(() => {
      const close = (pointer) => {
        if (pop.contains(pointer.target) || pointer.target === event.currentTarget) return;
        pop.remove();
        event.currentTarget.setAttribute('aria-expanded', 'false');
        document.removeEventListener('pointerdown', close, true);
      };
      document.addEventListener('pointerdown', close, true);
    }, 0);
  });

  function paintDoneToggle(hidden) {
    const btn = document.getElementById('listsDoneToggle');
    if (!btn) return;
    const on = hidden ?? Boolean(editorEl?.querySelector('[data-block-root]')?._blocks?.hideDone?.());
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? 'Show completed' : 'Hide completed');
    btn.title = on ? 'Show completed' : 'Hide completed';
    btn.innerHTML = on
      ? '<svg class="lists-eye" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2.8 14 13.2M3.2 5.6C2.2 6.5 1.5 8 1.5 8S3.8 12.2 8 12.2c1.1 0 2.1-.3 2.9-.7M6.2 4.1C6.8 3.9 7.4 3.8 8 3.8c4.2 0 6.5 4.2 6.5 4.2s-.5 1-1.4 1.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>'
      : '<svg class="lists-eye" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8S3.8 3.8 8 3.8 14.5 8 14.5 8 12.2 12.2 8 12.2 1.5 8 1.5 8Z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
  }

  document.getElementById('listsDoneToggle')?.addEventListener('click', () => {
    const blocks = editorEl?.querySelector('[data-block-root]')?._blocks;
    if (!blocks) return;
    blocks.setHideDone(!blocks.hideDone());
  });

  function listContextItems(id) {
    const list = listById(id);
    const items = [{ label: 'Open', action: () => openList(id) }];
    if (list && list.organizer === me) {
      items.push({
        label: 'Rename',
        action: () => {
          const title = root.querySelector(`[data-list-id="${CSS.escape(id)}"] .lists-card-title`)
            || root.querySelector(`[data-open-list="${CSS.escape(id)}"]`);
          if (title) beginRename(list, title);
        },
      });
    }
    items.push({
      label: 'Share',
      action: () => sharePicker('list', id).catch((err) => showError(err.message)),
    });
    items.push({ label: 'Delete list', danger: true, action: () => deleteOpenList(id) });
    return items;
  }

  function openListMenuItems() {
    if (!detail) return null;
    const blocks = editorEl?.querySelector('[data-block-root]')?._blocks;
    return [
      { label: 'Edit list', action: () => editOpenList() },
      { label: 'Share', action: () => sharePicker('list', detail.id).catch((err) => showError(err.message)) },
      { label: 'Export markdown', action: () => {
        const text = blocks?.exportMarkdown?.();
        if (!text) return;
        const blob = new Blob([text], { type: 'text/markdown' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${detail?.title || 'list'}.md`;
        link.click();
        URL.revokeObjectURL(link.href);
      } },
      { label: 'Item details', action: () => openInspector(blocks?.activeItem()) },
      { label: 'Delete list', danger: true, action: () => deleteOpenList() },
    ];
  }

  globalThis.AirdContextMenu?.add((target) => {
    if (!target?.closest || !root.contains(target)) return null;
    const note = target.closest('[data-open-note]');
    if (note?.dataset.listId && note.dataset.openNote) {
      return [{ label: 'Open', action: () => openNote(note.dataset.listId, note.dataset.openNote) }];
    }
    const listEl = target.closest('[data-open-list], article.lists-card[data-list-id]');
    if (listEl) {
      const id = listEl.dataset.openList || listEl.dataset.listId;
      if (id) return listContextItems(id);
    }
    const header = target.closest('.ub-fold > header');
    if (header) {
      const open = header.querySelector('[data-open-group]');
      const groupId = open?.dataset.openGroup;
      if (groupId && groupId !== '__all__') {
        const items = [{ label: 'Open', action: () => openGroup(groupId) }];
        const rename = header.querySelector('[data-rename-group]');
        const remove = header.querySelector('[data-remove-group]');
        if (rename) items.push({ label: 'Rename', action: () => rename.click() });
        if (remove) items.push({ label: 'Remove group', danger: true, action: () => remove.click() });
        return items;
      }
    }
    if (target.closest('#listsEditor') && detail && !target.closest('[contenteditable="true"]')) {
      return openListMenuItems();
    }
    return null;
  });

  document.getElementById('listsMoreBtn')?.addEventListener('click', (event) => {
    const blocks = editorEl?.querySelector('[data-block-root]')?._blocks;
    popMenu(event.currentTarget, [
      { label: 'New group', run: () => document.getElementById('listsGroupBtn')?.click() },
      { label: 'Edit list', run: () => editOpenList() },
      { label: 'Share', run: () => detail && sharePicker('list', detail.id).catch((err) => showError(err.message)) },
      { label: 'Export markdown', run: () => {
        const text = blocks?.exportMarkdown?.();
        if (!text) return;
        const blob = new Blob([text], { type: 'text/markdown' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `${detail?.title || 'list'}.md`;
        link.click();
        URL.revokeObjectURL(link.href);
      } },
      { label: 'Item details', run: () => openInspector(blocks?.activeItem()) },
      { label: 'Delete list', run: () => deleteOpenList() },
    ]);
  });

  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey)) return;
    if (event.key === '\\') {
      event.preventDefault();
      bodyEl?.classList.toggle('is-rail-collapsed');
      return;
    }
    if (event.key.toLowerCase() !== 'k') return;
    event.preventDefault();
    const mount = editorEl?.querySelector('[data-block-root]');
    if (mount?._blocks && activeListId) mount._blocks.focusFind();
    else openPalette();
  });

  function openPalette() {
    document.querySelector('.list-palette')?.remove();
    const node = document.createElement('div');
    node.className = 'list-palette';
    const rows = [];
    lists.forEach((list) => {
      rows.push({ label: list.title, hint: 'List', run: () => openList(list.id) });
      (list.notes || []).forEach((note) => {
        rows.push({ label: note.title, hint: list.title, run: () => openNote(list.id, note.id) });
      });
    });
    node.innerHTML = `<input class="list-palette-input" placeholder="Search lists and notes" />
      <div class="list-palette-rows"></div>`;
    document.body.appendChild(node);
    const input = node.querySelector('input');
    const box = node.querySelector('.list-palette-rows');
    let active = 0;
    const paintRows = () => {
      const query = input.value.trim().toLowerCase();
      const shown = rows.filter((row) => !query || row.label.toLowerCase().includes(query) || row.hint.toLowerCase().includes(query)).slice(0, 8);
      if (active >= shown.length) active = 0;
      box.innerHTML = shown.map((row, index) => `<button type="button" class="${index === active ? 'is-active' : ''}" data-index="${index}"><strong>${esc(row.label)}</strong><span>${esc(row.hint)}</span></button>`).join('')
        || '<p class="collab-empty">Nothing matches.</p>';
      box.querySelectorAll('button').forEach((button) => {
        button.addEventListener('click', () => {
          const pick = shown[Number(button.dataset.index)];
          node.remove();
          pick?.run();
        });
      });
      return shown;
    };
    let shown = paintRows();
    input.addEventListener('input', () => { active = 0; shown = paintRows(); });
    input.addEventListener('keydown', (key) => {
      if (key.key === 'Escape') {
        key.preventDefault();
        key.stopPropagation();
        node.remove();
      }
      if (key.key === 'ArrowDown' || key.key === 'ArrowUp') {
        key.preventDefault();
        const count = box.querySelectorAll('button').length;
        if (!count) return;
        active = (active + (key.key === 'ArrowDown' ? 1 : count - 1)) % count;
        shown = paintRows();
      }
      if (key.key === 'Enter') {
        key.preventDefault();
        shown[active]?.run();
        node.remove();
      }
    });
    input.focus();
  }

  refresh().catch((e) => {
    if (editorEl) editorEl.innerHTML = `<div class="collab-empty">${esc(e.message)}</div>`;
  });

  return { refresh };
}
