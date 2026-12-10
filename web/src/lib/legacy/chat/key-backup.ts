// The OneDrive half of chat key backup: aird/static/js/chat-key-backup.js
// (globalThis.AirdChatKeyBackup) on top of the OneDrive browser
// (aird/static/js/onedrive-fe, globalThis.AirdOneDriveFe). The key dialog
// loads both when it opens, for people the OneDrive browser plugin is on for.
// The key file itself (download, and restore from a file) goes through ./e2e.
//
// They never load before this browser has its key. chat-e2e.js asks
// AirdChatKeyBackup to restore from OneDrive before it makes a first key, and
// that restore reports success when OneDrive isn't signed in, which leaves
// the browser with no key at all. So the new pages don't restore from
// OneDrive on their own yet.

// Both answer false when OneDrive isn't signed in (older copies answered nothing).
interface KeyBackupEngine {
  /** Finds the key file in the saved OneDrive folder, imports it and reloads the page. */
  restoreFromConfiguredPath(statusEl: null, username: string): Promise<boolean | undefined>;
  /** Uploads the key file to the saved OneDrive folder. */
  backupToConfiguredOneDrive(statusEl: null): Promise<boolean | undefined>;
  getOdPathString(): string;
}

interface OneDriveBrowser {
  /** A token without asking (it may refresh one); null when signed out. */
  ensureAccessToken(): Promise<string | null>;
  /** OneDrive's own sign-in when needed: an overlay, or a trip to Microsoft and back to returnTo. Null when cancelled. */
  ensureSignedIn(options: { returnTo: string }): Promise<string | null>;
}

export interface OneDriveKeyBackup {
  /** The OneDrive folder used, for example "Aird/chat-keys". */
  readonly path: string;
  /** Whether OneDrive is signed in in this browser (it never shows the sign-in). */
  readonly signedIn: () => Promise<boolean>;
  /** False when OneDrive isn't signed in: nothing was saved. */
  readonly backup: () => Promise<boolean>;
  /** Reloads the page when it worked; false when OneDrive isn't signed in. */
  readonly restore: (username: string) => Promise<boolean>;
}

const page = globalThis as {
  AirdChatKeyBackup?: Partial<KeyBackupEngine>;
  AirdOneDriveFe?: Partial<OneDriveBrowser>;
  __ONEDRIVE_BROWSER_CONFIG?: { enabled?: boolean };
};

function engine(): KeyBackupEngine | null {
  const found = page.AirdChatKeyBackup;
  const complete =
    typeof found?.restoreFromConfiguredPath === 'function' &&
    typeof found.backupToConfiguredOneDrive === 'function' &&
    typeof found.getOdPathString === 'function';
  return complete ? (found as KeyBackupEngine) : null;
}

function oneDrive(): OneDriveBrowser | null {
  const found = page.AirdOneDriveFe;
  const complete = typeof found?.ensureAccessToken === 'function' && typeof found.ensureSignedIn === 'function';
  return complete ? (found as OneDriveBrowser) : null;
}

/** OneDrive key backup as this page has it loaded, or null. */
export function oneDriveKeyBackup(): OneDriveKeyBackup | null {
  const backups = engine();
  const drive = oneDrive();
  if (!backups || !drive) return null;
  // Checked first so the dialog can offer the sign-in before anything starts.
  const signedIn = async (): Promise<boolean> => Boolean(await drive.ensureAccessToken());
  return {
    path: backups.getOdPathString(),
    signedIn,
    backup: async () => {
      if (!(await signedIn())) return false;
      return (await backups.backupToConfiguredOneDrive(null)) !== false;
    },
    restore: async (username) => {
      if (!(await signedIn())) return false;
      return (await backups.restoreFromConfiguredPath(null, username)) !== false;
    },
  };
}

async function load(): Promise<OneDriveKeyBackup | null> {
  // What the old chat page sets inline; OneDrive reads its own settings from the server.
  page.__ONEDRIVE_BROWSER_CONFIG ??= { enabled: true };
  await import('@legacy/onedrive-fe/index.js');
  await import('@legacy/chat-key-backup.js');
  return oneDriveKeyBackup();
}

let loading: Promise<OneDriveKeyBackup | null> | null = null;

/** Loads the OneDrive browser and the backup module, once a page; null when they could not load. */
export function loadOneDriveKeyBackup(): Promise<OneDriveKeyBackup | null> {
  loading ??= load().catch(() => {
    loading = null;
    return null;
  });
  return loading;
}

/**
 * OneDrive's own sign-in; true once signed in. Call it with no modal dialog
 * open: its overlay would sit under the dialog, out of reach.
 */
export async function signInToOneDrive(): Promise<boolean> {
  const drive = oneDrive();
  if (!drive) return false;
  return Boolean(await drive.ensureSignedIn({ returnTo: globalThis.location.href }));
}
