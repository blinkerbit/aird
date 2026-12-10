// The automatic chat key restore from OneDrive on a browser without a key
// (chat-e2e.js loadOrCreateIdentity → AirdChatKeyBackup.tryRestoreFromConfiguredPath).
// It may say "restored" only when a key was really imported; otherwise the
// browser makes a new key. With nobody signed in to OneDrive here it said
// "restored" with no key, and the old /chat page failed on every load.
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const backupSource = readFileSync(path.join(root, 'aird/static/js/chat-key-backup.js'), 'utf8');

let realE2E;
let realDrive;

beforeAll(async () => {
  globalThis.__AIRD_CHAT_USER__ = 'ana';
  // OneDrive is set up on this server; nobody has signed in to it in this browser.
  globalThis.__ONEDRIVE_BROWSER_CONFIG = { enabled: true, clientId: '00000000-0000-4000-8000-000000000000' };
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new TypeError('no network in this test');
  }));
  await import('/static/js/onedrive-fe/index.js');
  new Function(backupSource)();
  await import('/static/js/chat-e2e.js');
  realE2E = globalThis.AirdChatE2E;
  realDrive = { ...globalThis.AirdOneDriveFe };
});

afterEach(() => {
  globalThis.AirdChatE2E = realE2E;
  Object.assign(globalThis.AirdOneDriveFe, realDrive);
});

describe('a browser without a chat key', () => {
  it('makes one when nobody is signed in to OneDrive here', async () => {
    // The real ensureAccessToken(): no OneDrive tokens in this browser, so null.
    const jwk = await globalThis.AirdChatE2E.init('ana', async () => ({}));
    expect(jwk).toMatchObject({ kty: 'EC', crv: 'P-256' });
  });
});

describe('tryRestoreFromConfiguredPath', () => {
  let e2e;
  let drive;
  let reload;
  const keyFile = { id: 'item-1', name: 'aird-chat-key-ana.json', file: {} };

  beforeEach(() => {
    reload = vi.spyOn(globalThis.location, 'reload').mockImplementation(() => {});
    e2e = {
      hasStoredIdentity: vi.fn(async () => false),
      backupFilename: (username) => `aird-chat-key-${username}.json`,
      importBackup: vi.fn(async () => undefined),
    };
    globalThis.AirdChatE2E = e2e;
    drive = {
      ensureAccessToken: vi.fn(async () => 'token-1'),
      ensureFolderPath: vi.fn(async () => 'folder-1'),
      listChildren: vi.fn(async () => [keyFile]),
      downloadItemText: vi.fn(async () => '{"username":"ana"}'),
    };
    Object.assign(globalThis.AirdOneDriveFe, drive);
  });

  it('says yes only after importing the key', async () => {
    expect(await globalThis.AirdChatKeyBackup.tryRestoreFromConfiguredPath('ana')).toBe(true);
    expect(e2e.importBackup).toHaveBeenCalledWith({ username: 'ana' }, 'ana');
    expect(reload).toHaveBeenCalled();
  });

  it('says no when nobody is signed in to OneDrive here', async () => {
    drive.ensureAccessToken.mockResolvedValue(null);
    expect(await globalThis.AirdChatKeyBackup.tryRestoreFromConfiguredPath('ana')).toBe(false);
    expect(e2e.importBackup).not.toHaveBeenCalled();
  });

  it('says no when the folder has no key file', async () => {
    drive.listChildren.mockResolvedValue([]);
    expect(await globalThis.AirdChatKeyBackup.tryRestoreFromConfiguredPath('ana')).toBe(false);
    expect(e2e.importBackup).not.toHaveBeenCalled();
  });

  it('never runs when this browser already has a key', async () => {
    e2e.hasStoredIdentity.mockResolvedValue(true);
    expect(await globalThis.AirdChatKeyBackup.tryRestoreFromConfiguredPath('ana')).toBe(false);
    expect(drive.ensureAccessToken).not.toHaveBeenCalled();
  });
});

describe('the backup buttons', () => {
  it('say so when nobody is signed in to OneDrive here', async () => {
    Object.assign(globalThis.AirdOneDriveFe, { ensureAccessToken: async () => null });
    const status = document.createElement('p');
    expect(await globalThis.AirdChatKeyBackup.backupToConfiguredOneDrive(status)).toBe(false);
    expect(status.textContent).toMatch(/Not signed in to OneDrive/);
    expect(status.classList.contains('text-error')).toBe(true);
  });
});
