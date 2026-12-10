// Pick files, or a folder, in Aird's Files from anywhere: attach files to a
// mail, a list item or a share, or choose where to save something. The dialogs
// load on first use, and open in the folder the last pick was made in.
//
//   const folder = await pickFolder({ title: t('mail.attachment.saveToFolderTitle', { name }) });
//   (with "New folder" in it, unless newFolder: false)
//   const files = await pickFiles({ title: t('…'), confirmLabel: (count) => t('…', { count }) });
import { openDialog } from '@kit/dialog';

/** Something picked in Files. */
export interface PickedFile {
  /** From the person's top folder: 'Work/report.pdf'. */
  readonly path: string;
  readonly name: string;
  /** Bytes; 0 for a folder. */
  readonly size: number;
  readonly isDir: boolean;
}

export interface PickFolderOptions {
  /** Already translated, such as "Save report.pdf to…". */
  readonly title: string;
  /** The main button; default "Save here". */
  readonly confirmLabel?: string;
  /** The folder to open in ('' is the top); default where the last pick was made. */
  readonly start?: string;
  /**
   * Offer "New folder" (made where the person is, then opened). Default true;
   * hidden anyway when the admin turned folder creation off.
   */
  readonly newFolder?: boolean;
}

export interface PickFilesOptions {
  /** Already translated. */
  readonly title: string;
  /** The main button's text for this many picked. */
  readonly confirmLabel: (count: number) => string;
  /** Pick one file only. */
  readonly single?: boolean;
  /** Folders can be picked too (a tick beside each; its name opens it). */
  readonly folders?: boolean;
  /** A short note beside a file, such as "Goes as a link" for big ones. */
  readonly note?: (file: PickedFile) => string | null;
  /**
   * Runs on the main button with the dialog still open and the button busy;
   * the dialog closes when it finishes, unless it returns false. If it
   * throws, the dialog stays open: say what went wrong yourself.
   */
  readonly confirm?: (files: readonly PickedFile[]) => Promise<boolean | void>;
  /** The folder to open in ('' is the top); default where the last pick was made. */
  readonly start?: string;
}

/** A folder in Files ('' is the top), or null when cancelled. */
export async function pickFolder(options: PickFolderOptions): Promise<string | null> {
  const { FolderDialog, registerPickerIcons } = await import('./files-pick-ui');
  registerPickerIcons();
  return openDialog<string>((slot) => <FolderDialog {...options} slot={slot} />);
}

/** What was picked in Files, or null when cancelled. */
export async function pickFiles(options: PickFilesOptions): Promise<PickedFile[] | null> {
  const { FilesDialog, registerPickerIcons } = await import('./files-pick-ui');
  registerPickerIcons();
  return openDialog<PickedFile[]>((slot) => <FilesDialog {...options} slot={slot} />);
}
