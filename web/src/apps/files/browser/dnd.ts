// Drops on a folder (a row, a tile or a crumb): files from the computer upload
// into it, entries dragged from the list move into it (copy with Ctrl or Alt).
// Each target says whether the person may do that, so the pointer shows "no"
// instead of a drop the server would refuse.
import { signal } from '@preact/signals';
import type { HTMLAttributes, TargetedDragEvent } from 'preact';
import { isFileDrag, readDrop } from '@kit/drop';
import { toast } from '@kit/toast';
import { parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { entryAt } from '../data/folders';
import { allowed } from '../data/refs';
import { baseName, type FileEntry } from '../data/types';
import { startUploads } from '../uploads';
import { droppedPaths, dropKind, isEntryDrag, startDrag } from './drag';

/** The folder a drag is over, for its highlight. */
export const dropOver = signal<string | null>(null);

/** The entry a dropped path names: as its folder listed it, else a stand-in (moves only need the path). */
function entryFor(path: string): FileEntry {
  return entryAt(path) ?? { path, name: baseName(path), isDir: false, size: 0, childCount: null, modified: 0, shared: false, tags: [] };
}

function accepts(event: DragEvent): boolean {
  if (isFileDrag(event)) return allowed('file_upload');
  return isEntryDrag(event) && allowed('file_rename');
}

/** Run a drop on `folder`. Moving a folder into itself, or an entry where it already is, does nothing. */
async function dropOn(folder: string, event: DragEvent): Promise<void> {
  if (isFileDrag(event)) {
    const files = await readDrop(event.dataTransfer, { folders: true });
    if (files.length) await startUploads(folder, files);
    return;
  }
  const paths = droppedPaths(event).filter((path) => path !== folder && !folder.startsWith(`${path}/`) && parentPath(path) !== folder);
  if (!paths.length) {
    toast({ message: t('files.drop.nothing'), tone: 'info' });
    return;
  }
  // Loaded lazily: actions pull in dialogs and the transfer engine.
  const { transferEntries } = await import('../actions');
  await transferEntries(dropKind(event), paths.map(entryFor), folder);
}

export interface DropProps {
  onDragOver: (event: TargetedDragEvent<HTMLElement>) => void;
  onDragLeave: (event: TargetedDragEvent<HTMLElement>) => void;
  onDrop: (event: TargetedDragEvent<HTMLElement>) => void;
}

/** Handlers that make an element a drop target for `folder`. */
export function dropTarget(folder: string): DropProps {
  return {
    onDragOver: (event) => {
      if (!isFileDrag(event) && !isEntryDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const ok = accepts(event);
      if (event.dataTransfer) event.dataTransfer.dropEffect = ok ? dropEffect(event) : 'none';
      dropOver.value = ok ? folder : null;
    },
    onDragLeave: (event) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      if (dropOver.value === folder) dropOver.value = null;
    },
    onDrop: (event) => {
      event.preventDefault();
      event.stopPropagation();
      dropOver.value = null;
      if (!accepts(event)) return;
      dropOn(folder, event).catch(() => toast({ message: t('files.drop.failed'), tone: 'error' }));
    },
  };
}

function dropEffect(event: DragEvent): 'copy' | 'move' {
  return isFileDrag(event) ? 'copy' : dropKind(event);
}

/** Handlers that make an entry draggable: the whole selection when it is part of it. */
export function dragSource(entry: FileEntry, selection: () => readonly FileEntry[]): Pick<HTMLAttributes<HTMLElement>, 'draggable' | 'onDragStart' | 'onDragEnd'> {
  return {
    draggable: true,
    onDragStart: (event) => {
      const picked = selection();
      startDrag(
        picked.some((item) => item.path === entry.path) ? picked : [entry],
        event,
      );
    },
    onDragEnd: () => {
      dropOver.value = null;
    },
  };
}
