// Copying Aird files to the person's OneDrive, through the kept OneDrive
// browser engine (aird/static/js/onedrive-fe: globalThis.AirdOneDriveFe). The
// engine signs in (its own overlay, or a trip to Microsoft and back), creates
// the folders, reads each file from Aird and uploads it with the person's
// token; nothing goes through Aird's server.
//
// Two engine quirks are handled here: closing its OneDrive folder picker never
// settled the copy (it now ends as "cancelled"), and the sign-in trip saves the
// copy in sessionStorage 'aird.onedriveFe.pending' to finish on return, which
// resumePending() picks up.
import { readRaw } from '@lib/storage';

export interface OneDriveItem {
  /** From the person's top folder, as Files names it: 'Work/report.pdf'. */
  readonly path: string;
  readonly isDir: boolean;
}

/** What the engine reports per file: 'uploading' when it starts one, 'done' when OneDrive has it. */
export interface OneDriveProgress {
  readonly file: string;
  readonly phase: 'uploading' | 'done';
  /** The selected item (file or folder) the file belongs to. */
  readonly item: string;
}

export interface OneDriveCopy {
  /** Files copied. */
  readonly uploaded: number;
}

interface CopyOptions {
  readonly onProgress?: (info: OneDriveProgress) => void;
}

interface Engine {
  runWithAuth(action: 'copyDefault' | 'copyFolder', items: readonly OneDriveItem[], options: CopyOptions): Promise<OneDriveCopy | null>;
  resumePendingAction(): Promise<OneDriveCopy | null>;
  isSignedIn(): Promise<boolean>;
  getDefaultSave(): { readonly path?: string };
}

const page = globalThis as {
  AirdOneDriveFe?: Partial<Engine>;
  __ONEDRIVE_BROWSER_CONFIG?: { enabled?: boolean };
};

const PENDING_KEY = 'aird.onedriveFe.pending';
const PICKER_CLASS = 'od-fe-picker-overlay';

function found(): Engine | null {
  const engine = page.AirdOneDriveFe;
  const complete =
    typeof engine?.runWithAuth === 'function' &&
    typeof engine.resumePendingAction === 'function' &&
    typeof engine.isSignedIn === 'function' &&
    typeof engine.getDefaultSave === 'function';
  return complete ? (engine as Engine) : null;
}

let loading: Promise<Engine | null> | null = null;

/** Loads the engine once a page; null when it could not load. */
function load(): Promise<Engine | null> {
  loading ??= (async () => {
    // What the old Files page set inline; the engine reads its own settings from the server.
    page.__ONEDRIVE_BROWSER_CONFIG ??= { enabled: true };
    await import('@legacy/onedrive-fe/index.js');
    return found();
  })().catch(() => {
    loading = null;
    return null;
  });
  return loading;
}

/**
 * Settles with null when the engine's folder picker goes away without a pick
 * (its ✕ or a click outside), which the engine itself never reports.
 */
function whenPickerAbandoned(): { promise: Promise<null>; stop: () => void } {
  let stop = (): void => undefined;
  const promise = new Promise<null>((resolve) => {
    let seen = false;
    const observer = new MutationObserver(() => {
      const open = document.body.querySelector(`.${PICKER_CLASS}`) !== null;
      if (open) seen = true;
      // A pick removes the picker just before the copy's own answer: wait a
      // task so that answer wins.
      else if (seen) setTimeout(() => resolve(null), 0);
    });
    observer.observe(document.body, { childList: true });
    stop = () => observer.disconnect();
  });
  return { promise, stop };
}

/**
 * Copy items to OneDrive: into the saved default folder (Aird/datacopy at
 * first), or into a folder the person picks in OneDrive. Null when they cancel
 * the sign-in or the picker. Throws with OneDrive's message when it fails, and
 * when the engine can't load.
 */
export async function copyToOneDrive(items: readonly OneDriveItem[], options: CopyOptions & { readonly pick?: boolean } = {}): Promise<OneDriveCopy | null> {
  const engine = await load();
  if (!engine) throw new Error('OneDrive could not load');
  const copy = engine.runWithAuth(options.pick ? 'copyFolder' : 'copyDefault', items, { onProgress: options.onProgress });
  if (!options.pick) return copy;
  const abandoned = whenPickerAbandoned();
  try {
    return await Promise.race([copy, abandoned.promise]);
  } finally {
    abandoned.stop();
  }
}

/** The default OneDrive folder copies go to ('aird/datacopy' until the person picks another). */
export async function oneDriveFolder(): Promise<string> {
  const engine = await load();
  return engine?.getDefaultSave().path ?? 'aird/datacopy';
}

/** Whether a copy waits to finish after the sign-in trip to Microsoft (cheap: no engine load). */
export function oneDrivePending(): boolean {
  return readRaw(PENDING_KEY, 'session') !== null;
}

/**
 * Finish a copy saved before the sign-in trip; null when there is none or
 * OneDrive isn't signed in. It reports no progress: the saved copy lost its
 * progress callback on the trip.
 */
export async function resumeOneDrive(): Promise<OneDriveCopy | null> {
  if (!oneDrivePending()) return null;
  const engine = await load();
  if (!engine || !(await engine.isSignedIn())) return null;
  return engine.resumePendingAction();
}
