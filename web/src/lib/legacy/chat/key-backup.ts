// The OneDrive half of chat key backup, kept in aird/static/js/chat-key-backup.js
// (globalThis.AirdChatKeyBackup) on top of the OneDrive browser
// (aird/static/js/onedrive-fe, globalThis.AirdOneDriveFe). The new shell loads
// neither yet, and the old module exports only the restore from the configured
// folder (backing up to OneDrive isn't exported), so this reports what is
// there and stays null otherwise. The key file itself (download and restore)
// goes through ./e2e.

interface KeyBackupEngine {
  /** Finds the key file in the configured OneDrive folder, imports it and reloads the page. */
  restoreFromConfiguredPath(statusEl: null, username: string): Promise<void>;
  getOdPathString(): string;
}

interface OneDriveBrowser {
  ensureAccessToken?: unknown;
  ensureFolderPath?: unknown;
}

export interface OneDriveKeyRestore {
  /** The OneDrive folder searched, for example "Aird/chat-keys". */
  readonly path: string;
  /** Reloads the page when it worked; resolves without reloading when sign-in was cancelled. */
  restore(username: string): Promise<void>;
}

function engine(): KeyBackupEngine | null {
  const found = (globalThis as { AirdChatKeyBackup?: Partial<KeyBackupEngine> }).AirdChatKeyBackup;
  if (typeof found?.restoreFromConfiguredPath !== 'function' || typeof found.getOdPathString !== 'function') return null;
  return found as KeyBackupEngine;
}

function oneDriveReady(): boolean {
  const od = (globalThis as { AirdOneDriveFe?: OneDriveBrowser }).AirdOneDriveFe;
  return typeof od?.ensureAccessToken === 'function' && typeof od.ensureFolderPath === 'function';
}

/** Restore from OneDrive, when this page has the OneDrive browser and the old backup module. */
export function oneDriveKeyRestore(): OneDriveKeyRestore | null {
  const found = engine();
  if (!found || !oneDriveReady()) return null;
  return {
    path: found.getOdPathString(),
    restore: (username) => found.restoreFromConfiguredPath(null, username),
  };
}
