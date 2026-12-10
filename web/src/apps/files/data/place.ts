// Where the person is in Files: the folder shown, and the file open in the
// viewer (if one is). Actions run from the command bar or a shortcut read it.
import { signal } from '@preact/signals';
import type { FileEntry } from './types';

export interface Place {
  /** The folder shown, or the folder of the file open ('' the top). */
  readonly folder: string;
  /** The file open in the viewer. */
  readonly file: FileEntry | null;
}

export const place = signal<Place>({ folder: '', file: null });

/** Whether Files is showing something now (actions without a selection need a folder). */
export const inFiles = signal(false);
