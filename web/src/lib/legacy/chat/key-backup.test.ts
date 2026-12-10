// OneDrive key backup through the old modules' globals, loaded on demand.
import { describe, expect, it, vi } from 'vitest';
import { loadOneDriveKeyBackup, signInToOneDrive } from './key-backup';

const drive = vi.hoisted(() => ({
  ensureAccessToken: vi.fn<() => Promise<string | null>>(),
  ensureSignedIn: vi.fn<(options: { returnTo: string }) => Promise<string | null>>(),
}));
const backups = vi.hoisted(() => ({
  backupToConfiguredOneDrive: vi.fn<(statusEl: null) => Promise<boolean | undefined>>(),
  restoreFromConfiguredPath: vi.fn<(statusEl: null, username: string) => Promise<boolean | undefined>>(),
  getOdPathString: () => 'Aird/chat-keys',
}));

vi.mock('@legacy/onedrive-fe/index.js', () => {
  Object.assign(globalThis, { AirdOneDriveFe: drive });
  return {};
});
vi.mock('@legacy/chat-key-backup.js', () => {
  Object.assign(globalThis, { AirdChatKeyBackup: backups });
  return {};
});

const page = globalThis as { __ONEDRIVE_BROWSER_CONFIG?: { enabled?: boolean } };

async function loaded() {
  const found = await loadOneDriveKeyBackup();
  if (!found) throw new Error('OneDrive key backup did not load');
  return found;
}

describe('OneDrive key backup', () => {
  it('loads OneDrive and the backup module once, and says which folder it uses', async () => {
    const first = await loaded();
    expect(await loadOneDriveKeyBackup()).toBe(first);
    expect(first.path).toBe('Aird/chat-keys');
    expect(page.__ONEDRIVE_BROWSER_CONFIG).toEqual({ enabled: true });
  });

  it('saves nothing while OneDrive is signed out, and backs up once it is signed in', async () => {
    const found = await loaded();
    backups.backupToConfiguredOneDrive.mockResolvedValue(true);
    drive.ensureAccessToken.mockResolvedValueOnce(null);
    expect(await found.signedIn()).toBe(false);
    drive.ensureAccessToken.mockResolvedValueOnce(null);
    expect(await found.backup()).toBe(false);
    expect(backups.backupToConfiguredOneDrive).not.toHaveBeenCalled();
    drive.ensureAccessToken.mockResolvedValueOnce('token-1');
    expect(await found.backup()).toBe(true);
    expect(backups.backupToConfiguredOneDrive).toHaveBeenCalledWith(null);
    // Signed out between the check and the upload: the module says so.
    drive.ensureAccessToken.mockResolvedValueOnce('token-1');
    backups.backupToConfiguredOneDrive.mockResolvedValueOnce(false);
    expect(await found.backup()).toBe(false);
  });

  it("restores this person's key, and passes on what went wrong", async () => {
    const found = await loaded();
    drive.ensureAccessToken.mockResolvedValue('token-1');
    backups.restoreFromConfiguredPath.mockResolvedValueOnce(true);
    expect(await found.restore('ana')).toBe(true);
    expect(backups.restoreFromConfiguredPath).toHaveBeenCalledWith(null, 'ana');
    backups.restoreFromConfiguredPath.mockRejectedValueOnce(new Error('Could not find the key file'));
    await expect(found.restore('ana')).rejects.toThrow('Could not find the key file');
  });

  it("signs in with OneDrive's own sign-in, coming back to this page", async () => {
    await loaded();
    drive.ensureSignedIn.mockResolvedValueOnce('token-1').mockResolvedValueOnce(null);
    expect(await signInToOneDrive()).toBe(true);
    expect(drive.ensureSignedIn).toHaveBeenCalledWith({ returnTo: globalThis.location.href });
    expect(await signInToOneDrive()).toBe(false);
  });
});
