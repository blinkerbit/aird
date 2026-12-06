"use strict";

import { showDialog, getChatEnabled, getCanTag } from './util.js';
import { copyToClipboard } from '../core/clipboard.js';
import { initUploadUi } from './upload.js';
import { initBrowseSelectionUi } from './selection-ui.js';
import { wireBrowseBulkActions, renameItem, deleteItem, downloadFileViaHttp, bulkMove, bulkCopy } from './bulk-actions.js';
import { bulkAddTags, initTagsUi, openRowTagPopover } from './tags.js';
import { initRowMoreMenus, registerRowMoreAction, rowMoreActionList } from './row-more-menu.js';
import { encodeBrowsePath, rowIsDir } from './rows.js';
import { queueBrowseAttach } from '../chat-attach.js';
import { SelectionStore } from './selection-store.js';
import {
  openShareByTag,
  showShareDetails,
  wireSharePopupClose,
  wireShareActionDelegation,
} from './shares.js';
import { initOneDriveFeUi } from '../onedrive-fe/index.js';
import { registerOneDriveFeBrowseActions } from './onedrive-fe-actions.js';
import { initBrowseGitlabPanel } from './gitlab-panel.js';
import { initBrowseTypeFilter } from './type-filter.js';
import { initFileSheet } from './file-sheet.js';
import {
  initFileListViewToggle,
  initFileGridToggle,
  initMobileActionMenus,
  initBrowseKeyboardShortcuts,
  initBrowseColumnResize,
  wireBrowseRowActions,
  wireBrowseTableDelegation,
  wireMobileSortSelect,
} from './table-ui.js';

let _browseBooted = false;

function wireCopyPathBtn() {
  const copyPathBtn = document.getElementById('copyPathBtn');
  if (!copyPathBtn) return;
  copyPathBtn.addEventListener('click', async function () {
    const path = document.getElementById('currentPath')?.value ?? '';
    const text = '/' + (path.replace(/^\/+/, ''));
    try {
      const ok = await copyToClipboard(text);
      if (!ok) throw new Error('clipboard write failed');
      const original = copyPathBtn.textContent;
      copyPathBtn.classList.add('copied');
      copyPathBtn.textContent = '✓';
      setTimeout(() => {
        copyPathBtn.classList.remove('copied');
        copyPathBtn.textContent = original;
      }, 1200);
    } catch (e) {
      console.warn('Copy path failed:', e);
      await showDialog('Failed to copy path to clipboard', 'Error');
    }
  });
}

function runInitStep(name, fn) {
  try {
    fn();
  } catch (err) {
    console.error('Browse init failed:', name, err);
  }
}

function browseFeatures() {
  return globalThis.__BROWSE_CONFIG?.features || {};
}

function registerRowContextActions() {
  registerRowMoreAction({
    id: 'open',
    label: 'Open',
    when: (ctx) => !!ctx?.path,
    run: (ctx) => {
      const href = ctx.row?.querySelector('a.file-link')?.getAttribute('href');
      if (href) globalThis.location.assign(href);
    },
  });
  registerRowMoreAction({
    id: 'download',
    label: 'Download',
    when: (ctx) => !!ctx?.path && !ctx.isDir && !!browseFeatures().download,
    run: (ctx) => downloadFileViaHttp(ctx.path),
  });
  registerRowMoreAction({
    id: 'share',
    label: 'Share',
    when: (ctx) => !!ctx?.row?.querySelector('[data-share-path]'),
    run: (ctx) => showShareDetails(ctx.path),
  });
  registerRowMoreAction({
    id: 'tags',
    label: 'Tags',
    when: (ctx) => !!ctx?.path && getCanTag(),
    run: (ctx) => openRowTagPopover(ctx.path, ctx.row),
  });
  registerRowMoreAction({
    id: 'rename',
    label: 'Rename',
    when: (ctx) => !!ctx?.path && !!browseFeatures().rename,
    run: (ctx) => renameItem(ctx.path),
  });
  registerRowMoreAction({
    id: 'edit',
    label: 'Edit',
    when: (ctx) => !!ctx?.path && !ctx.isDir && !!browseFeatures().edit,
    run: (ctx) => {
      globalThis.location.href = '/edit/' + encodeBrowsePath(ctx.path);
    },
  });
  registerRowMoreAction({
    id: 'delete',
    label: 'Delete',
    danger: true,
    when: (ctx) => !!ctx?.path && !!browseFeatures().delete,
    run: (ctx) => deleteItem(ctx.path, !!ctx.isDir),
  });
}

function fileRowContext(row) {
  return {
    path: row.dataset.path || '',
    isDir: row.dataset.isDir === '1' || rowIsDir(row),
    name: row.querySelector('.file-name')?.textContent?.trim() || '',
    row,
  };
}

function registerBrowseContextMenu() {
  globalThis.AirdContextMenu?.add((target) => {
    const row = target?.closest?.('tr.file-row');
    if (!row?.dataset.path) return null;
    const ctx = fileRowContext(row);
    const selected = SelectionStore.getAll();
    if (selected.length > 1 && selected.includes(ctx.path)) {
      return [
        { labelOnly: true, label: `${selected.length} selected` },
        { label: 'Move', action: () => bulkMove() },
        { label: 'Copy', action: () => bulkCopy() },
      ];
    }
    return rowMoreActionList().filter((action) => {
      try { return action.when(ctx); } catch { return false; }
    }).map((action) => ({
      label: action.label,
      danger: action.danger,
      action: () => action.run(ctx),
    }));
  });
}

function registerSendToChatAction() {
  if (!getChatEnabled()) return;
  registerRowMoreAction({
    id: 'send-to-chat',
    label: 'Send to chat',
    when: (ctx) => !!ctx?.path,
    run: (ctx) => queueBrowseAttach(ctx.path, !!ctx.isDir),
  });
}

export function initBrowsePage() {
  if (_browseBooted) return;
  _browseBooted = true;

  runInitStep('FolderPicker', () => globalThis.AirdFolderPicker?.init?.());
  runInitStep('upload', initUploadUi);
  runInitStep('fileSheet', initFileSheet);
  runInitStep('rowActions', wireBrowseRowActions);
  runInitStep('sharePopupClose', wireSharePopupClose);
  runInitStep('selectionUi', initBrowseSelectionUi);
  runInitStep('fileListView', initFileListViewToggle);
  runInitStep('fileGrid', initFileGridToggle);
  runInitStep('typeFilter', initBrowseTypeFilter);
  runInitStep('mobileMenus', initMobileActionMenus);
  runInitStep('bulkActions', () => wireBrowseBulkActions({ bulkAddTags, openShareByTag }));
  runInitStep('copyPath', wireCopyPathBtn);
  runInitStep('mobileSort', wireMobileSortSelect);
  runInitStep('tags', initTagsUi);
  runInitStep('tableDelegation', wireBrowseTableDelegation);
  runInitStep('shareActions', wireShareActionDelegation);
  runInitStep('keyboard', initBrowseKeyboardShortcuts);
  runInitStep('columnResize', initBrowseColumnResize);
  runInitStep('rowContextActions', registerRowContextActions);
  runInitStep('onedriveFeActions', registerOneDriveFeBrowseActions);
  runInitStep('chatSend', registerSendToChatAction);
  runInitStep('contextMenu', registerBrowseContextMenu);
  runInitStep('rowMoreMenu', initRowMoreMenus);
  runInitStep('onedriveFe', initOneDriveFeUi);
  runInitStep('gitlabPanel', initBrowseGitlabPanel);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initBrowsePage);
} else {
  initBrowsePage();
}
