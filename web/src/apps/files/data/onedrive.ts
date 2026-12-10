// "Copy to OneDrive": the kept OneDrive engine does the copying in this
// browser; Files shows it as a row in the transfers panel (the old page showed
// nothing until it ended) and says how it went.
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { copyToOneDrive, oneDriveFolder, oneDrivePending, resumeOneDrive, tracker } from '@lib/legacy/transfers';
import { openTransfers } from '../transfers/state';
import type { FileEntry } from './types';

function reason(error: unknown): string {
  return error instanceof Error && error.message ? error.message : t('files.onedrive.failedUnknown');
}

/** Copy entries to OneDrive: to the saved folder, or (`pick`) to one chosen in OneDrive. */
export async function copyEntriesToOneDrive(entries: readonly FileEntry[], pick: boolean): Promise<void> {
  const first = entries[0];
  if (!first) return;
  const name = entries.length === 1 ? first.name : t('files.onedrive.items', { count: entries.length });
  const id = tracker.addTransfer(t('files.onedrive.row', { name }), 0, 'upload', { status: 'preparing', detail: t('files.onedrive.starting') });
  openTransfers();
  let copied = 0;
  try {
    const result = await copyToOneDrive(
      entries.map((entry) => ({ path: entry.path, isDir: entry.isDir })),
      {
        pick,
        onProgress: (info) => {
          if (info.phase === 'done') copied += 1;
          else tracker.setTransferStatus(id, 'preparing', t('files.onedrive.copying', { file: info.file, count: copied }));
        },
      },
    );
    if (!result) {
      // Sign-in or folder picker closed: nothing was copied.
      tracker.removeTransfer(id);
      return;
    }
    tracker.completeTransfer(id);
    toast({ message: t('files.onedrive.done', { count: result.uploaded, folder: pick ? t('files.onedrive.picked') : await oneDriveFolder() }), tone: 'success' });
  } catch (error) {
    tracker.failTransfer(id, reason(error));
    toast({ message: t('files.onedrive.failed', { reason: reason(error) }), tone: 'error' });
  }
}

/** After the sign-in trip to Microsoft: finish the copy that started it. */
export async function finishOneDriveCopy(): Promise<void> {
  if (!oneDrivePending()) return;
  const id = tracker.addTransfer(t('files.onedrive.resumed'), 0, 'upload', { status: 'preparing', detail: t('files.onedrive.starting') });
  try {
    const result = await resumeOneDrive();
    if (!result) {
      tracker.removeTransfer(id);
      return;
    }
    tracker.completeTransfer(id);
    toast({ message: t('files.onedrive.done', { count: result.uploaded, folder: await oneDriveFolder() }), tone: 'success' });
  } catch (error) {
    tracker.failTransfer(id, reason(error));
    openTransfers();
  }
}
