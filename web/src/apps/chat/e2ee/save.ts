// "Save to Files" for an end-to-end message's files: the server can't copy
// what it can't read, so each file is opened here and uploaded as a plain
// copy into the folder picked, after the person agreed to a plain copy
// (./parts confirmPlainCopy). With Encrypted storage (Files' shared action
// files.vault-save, flag e2ee) the person is offered an encrypted copy first.
import { actionContext, ensureAction, runAction } from '@actions';
import { confirmDialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { e2eeFlags } from '@lib/e2ee/config';
import type { TransferEngine } from '@lib/legacy/transfers';
import type { Conversation, Message } from '../data/types';
import { indexOfObject, MAX_OPEN_BYTES, openFile } from './files';
import { opened, type SealedFile } from './state';

/** '/a/b/' → 'a/b' (the transfer engine's folders start at the person's top folder). */
export function folderPath(folder: string): string {
  return folder
    .split('/')
    .filter((part) => part !== '')
    .join('/');
}

async function saveOne(engine: TransferEngine, c: Conversation, m: Message, file: SealedFile | undefined, where: string): Promise<boolean> {
  const index = file ? indexOfObject(m.metadata?.attachments ?? [], file.id) : -1;
  if (!file || index < 0) return false;
  try {
    const blob = await openFile(c.id, m.id, index, file, MAX_OPEN_BYTES);
    return (await engine.upload({ file: new File([blob], file.name, { type: file.type }), folder: where, name: file.name })) === 'done';
  } catch {
    return false;
  }
}

const VAULT_SAVE = 'files.vault-save';

/**
 * Offer to keep these files encrypted, in Encrypted storage (Files' action
 * files.vault-save, which takes blob: URLs). True when the person chose it
 * (it then saved them and said how it went); false for a plain copy instead,
 * or when Encrypted storage isn't there.
 */
export async function saveEncrypted(c: Conversation, m: Message, positions: readonly number[]): Promise<boolean> {
  const action = await ensureAction(VAULT_SAVE);
  const probe = { ...actionContext.value, selection: [{ kind: 'files.path' as const, id: 'probe', url: 'blob:probe' }] };
  if (!action?.when(probe)) return false;
  // A managed account (its admin can recover it) isn't told "only you can open it" (/api/me's flags, as lib/e2ee was given them).
  const body = t(e2eeFlags()?.['e2eeManaged'] === true ? 'chat.e2ee.vaultBodyManaged' : 'chat.e2ee.vaultBody');
  const keep = await confirmDialog({ title: t('chat.e2ee.vaultTitle'), body, confirmLabel: t('chat.e2ee.vaultConfirm'), cancelLabel: t('chat.e2ee.vaultPlain') });
  if (!keep) return false;
  const files = opened.value.get(m.id)?.payload.files ?? [];
  const urls: string[] = [];
  try {
    const selection = [];
    for (const position of positions) {
      const file = files[position];
      const index = file ? indexOfObject(m.metadata?.attachments ?? [], file.id) : -1;
      if (!file || index < 0) continue;
      const url = URL.createObjectURL(await openFile(c.id, m.id, index, file, MAX_OPEN_BYTES));
      urls.push(url);
      selection.push({ kind: 'files.path' as const, id: file.name, title: file.name, url });
    }
    if (selection.length) await runAction(action, { ...actionContext.value, selection });
  } catch {
    toast({ message: t('chat.e2ee.openFailed'), tone: 'error' });
  } finally {
    for (const url of urls) URL.revokeObjectURL(url);
  }
  return true;
}

/** Save plain copies of these files (positions in the sealed payload) into `folder`, and say how it went. */
export async function savePlainCopies(c: Conversation, m: Message, positions: readonly number[], folder: string): Promise<void> {
  const files = opened.value.get(m.id)?.payload.files ?? [];
  const { loadTransfers } = await import('@lib/legacy/transfers');
  const engine = await loadTransfers();
  const where = folderPath(folder);
  let saved = 0;
  for (const position of positions) if (await saveOne(engine, c, m, files[position], where)) saved += 1;
  const failed = positions.length - saved;
  const only = positions.length === 1 ? files[positions[0]!] : undefined;
  if (only && saved === 1) {
    toast({ message: t('chat.msg.savedTo', { path: where ? `${where}/${only.name}` : only.name }), tone: 'success' });
    return;
  }
  const summary = t('chat.msg.savedMany', { count: saved });
  toast({ message: failed ? `${summary} ${t('chat.e2ee.someFailed', { count: failed })}` : summary, tone: failed ? 'warning' : 'success' });
}
