// The new shell's key backup dialog drives OneDrive through
// globalThis.AirdChatKeyBackup: backing up to the saved OneDrive folder and
// restoring from it. Both need the OneDrive helpers (onedrive-fe/index.js).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = readFileSync(path.join(root, 'aird/static/js/chat-key-backup.js'), 'utf8');

const bundle = { username: 'ana', exported_at: '2026-12-10T09:00:00Z' };

describe('chat key backup to OneDrive', () => {
  let drive;

  beforeAll(async () => {
    await import('/static/js/onedrive-fe/index.js');
    new Function(source)();
  });

  beforeEach(() => {
    localStorage.clear();
    globalThis.AirdChatE2E = {
      exportBackup: vi.fn(async () => bundle),
      backupFilename: (username) => `aird-chat-key-${username}.json`,
    };
    // The real OneDrive helpers, with the network calls replaced.
    drive = {
      ensureAccessToken: vi.fn(async () => 'token-1'),
      ensureFolderPath: vi.fn(async () => 'folder-1'),
      uploadBlob: vi.fn(async () => ({ id: 'file-1' })),
    };
    Object.assign(globalThis.AirdOneDriveFe, drive);
  });

  it('backs up to the saved folder and remembers where', async () => {
    const backup = globalThis.AirdChatKeyBackup;
    await backup.backupToConfiguredOneDrive(null);
    expect(drive.ensureFolderPath).toHaveBeenCalledWith('token-1', backup.getOdPathParts());
    const [token, folderId, filename, blob] = drive.uploadBlob.mock.calls[0];
    expect([token, folderId, filename]).toEqual(['token-1', 'folder-1', 'aird-chat-key-ana.json']);
    expect(JSON.parse(await blob.text())).toEqual(bundle);
    expect(backup.loadOdMap()).toMatchObject({ folderId: 'folder-1', username: 'ana' });
  });

  it('stops quietly when OneDrive sign-in is cancelled', async () => {
    drive.ensureAccessToken.mockResolvedValueOnce(null);
    await globalThis.AirdChatKeyBackup.backupToConfiguredOneDrive(null);
    expect(drive.uploadBlob).not.toHaveBeenCalled();
  });
});
