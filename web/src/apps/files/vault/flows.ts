// Move in and Move out, with the questions they ask first.
import type { EntityRef } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { confirmDialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { navigate, pickFolder } from '@shell';
import type { FileEntry as PlainEntry } from '../data/types';
import { e2eeLib, ensureRoot } from './data';
import type { FolderView } from './data';
import { ROOT, type FileEntry } from './model';
import { moveIn, moveOut, uploadFiles } from './ops';

/** Encrypt plain files into Encrypted storage's top folder, deleting each plain copy once it is in. */
export async function moveInFlow(entries: readonly PlainEntry[]): Promise<void> {
  const files = entries.filter((entry) => !entry.isDir);
  if (!files.length) return;
  const lib = await e2eeLib();
  if (lib.e2ee.state.value !== 'on') {
    toast({ message: t('files.vault.needKeys'), tone: 'warning', action: { label: t('files.vault.setUp'), run: () => navigate('/keys/setup') } });
    return;
  }
  const ok = await confirmDialog({
    title: t('files.vault.moveInTitle', { count: files.length }),
    body: t('files.vault.moveInBody'),
    confirmLabel: t('files.vault.moveIn'),
  });
  if (!ok) return;
  await ensureRoot();
  const moved = await moveIn(
    ROOT,
    files.map((entry) => ({ path: entry.path, name: entry.name, size: entry.size })),
  );
  if (moved.length === files.length) {
    toast({ message: t('files.vault.movedIn', { count: moved.length }), tone: 'success', action: { label: t('files.vault.open'), run: () => navigate('/files/.aird-vault') } });
  } else {
    toast({ message: t('files.vault.movedInSome', { done: moved.length, count: files.length }), tone: 'warning' });
  }
}

/**
 * Save bytes another section opened on this device (chat's end-to-end files)
 * into Encrypted storage's top folder, so they stay end-to-end: each ref is a
 * files.path ref whose url is a blob: URL and whose title is the file's name.
 */
export async function saveBytesFlow(refs: readonly EntityRef[]): Promise<void> {
  const lib = await e2eeLib();
  if (lib.e2ee.state.value !== 'on') {
    toast({ message: t('files.vault.needKeys'), tone: 'warning', action: { label: t('files.vault.setUp'), run: () => navigate('/keys/setup') } });
    return;
  }
  await ensureRoot();
  const http = getEngine().http;
  const files: File[] = [];
  for (const ref of refs) {
    if (!ref.url) continue;
    const blob = await http.get<Blob>(ref.url, { expect: 'blob', timeoutMs: 0 });
    files.push(new File([blob], ref.title || ref.id, { type: blob.type }));
  }
  const report = await uploadFiles(ROOT, files);
  if (report.done) {
    toast({ message: t('files.vault.savedIn', { count: report.done }), tone: 'success', action: { label: t('files.vault.open'), run: () => navigate('/files/.aird-vault') } });
  }
  if (report.failed) toast({ message: t('files.vault.uploadFailed', { count: report.failed }), tone: 'error' });
}

/** Decrypt a file into a plain folder the person picks, after saying the server can read it there. */
export async function moveOutFlow(view: FolderView, id: string, entry: FileEntry): Promise<void> {
  const ok = await confirmDialog({
    title: t('files.vault.moveOutTitle', { name: entry.name }),
    body: t('files.vault.moveOutBody'),
    confirmLabel: t('files.vault.moveOut'),
    danger: true,
  });
  if (!ok) return;
  const folder = await pickFolder({ title: t('files.vault.moveOutWhere') });
  if (folder === null) return;
  const outcome = await moveOut(view.folder, id, folder);
  if (outcome === 'done') toast({ message: t('files.vault.movedOut', { name: entry.name }), tone: 'success' });
  else if (outcome === 'failed') toast({ message: t('files.vault.moveOutFailed'), tone: 'error' });
}
