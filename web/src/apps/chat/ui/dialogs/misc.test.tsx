// Key backup, group calls, the image viewer and message search.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '@kit/dialog';
import { Toaster, toasts } from '@kit/toast';
import { callsEnabled, startGroupCall } from '@lib/legacy/chat/calls';
import { downloadKeyBackup, e2eSupported, importKeyBackup, type KeyBackupBundle } from '@lib/legacy/chat/e2e';
import { loadOneDriveKeyBackup, signInToOneDrive, type OneDriveKeyBackup } from '@lib/legacy/chat/key-backup';
import { writeRaw } from '@lib/storage';
import { chatApi } from '../../data/api';
import { texts } from '../../data/decrypt';
import { conversations, me, thread } from '../../data/store';
import type { Conversation, Member, Message } from '../../data/types';
import { ChatDialogHost, closeChatDialogs, openChatSearch, openGroupCall, openImageViewer, openKeyBackup, type ChatSearchHit } from './host';
import { viewerStep } from './ImageViewer';
import { reloadPage } from './page';
import { excerpt } from './SearchDialog';
import { fitScale, keepInside, maxScale, wheelFactor, zoomTo } from './viewer-zoom';

vi.mock('../../data/api', () => ({
  chatApi: { conversations: vi.fn(), search: vi.fn() },
  avatarUrl: (username: string) => `/api/avatar/${username}`,
}));

vi.mock('@lib/legacy/chat/e2e', () => ({
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  e2eSupported: vi.fn(),
  initE2E: vi.fn(),
  decryptText: vi.fn(),
  ensureConversationKey: vi.fn(),
  requestKeyShare: vi.fn(),
  downloadKeyBackup: vi.fn(),
  importKeyBackup: vi.fn(),
}));

vi.mock('@lib/legacy/chat/calls', () => ({ callsEnabled: vi.fn(), startGroupCall: vi.fn() }));
vi.mock('@lib/legacy/chat/key-backup', () => ({ loadOneDriveKeyBackup: vi.fn(), signInToOneDrive: vi.fn() }));

const shell = vi.hoisted((): { plugins: Record<string, boolean> } => ({ plugins: {} }));
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useMe: () => ({ plugins: shell.plugins }),
}));
vi.mock('./page', () => ({ reloadPage: vi.fn() }));

function oneDriveDrive(signedIn: boolean): OneDriveKeyBackup {
  return {
    path: 'Aird/chat-keys',
    signedIn: vi.fn(() => Promise.resolve(signedIn)),
    backup: vi.fn(() => Promise.resolve(true)),
    restore: vi.fn(() => Promise.resolve(true)),
  };
}

function member(username: string, accepted = 1): Member {
  return { username, display_name: username.charAt(0).toUpperCase() + username.slice(1), accepted };
}

function conv(id: string, kind: 'dm' | 'group', members: readonly Member[], title = ''): Conversation {
  const peer = kind === 'dm' ? (members[1]?.username ?? '') : '';
  return {
    id,
    kind,
    title,
    peer_username: peer,
    peer_display_name: peer,
    members,
    request: null,
    muted: false,
    updated_at: '2026-12-01T10:00:00Z',
    unread: 0,
    last_preview: '',
    last_type: null,
    last_e2e: null,
    avatar_url: '',
  };
}

function message(id: string, conversationId: string, sender: string, body: string, e2e = false): Message {
  return {
    id,
    conversation_id: conversationId,
    sender_username: sender,
    msg_type: 'text',
    body: e2e ? '' : body,
    metadata: {},
    reply_to_id: null,
    edited_at: null,
    created_at: '2026-12-01T10:00:00Z',
    reactions: [],
    e2e: e2e ? { v: 1, iv: 'i', ct: 'c' } : null,
  } as unknown as Message;
}

const BUNDLE: KeyBackupBundle = {
  v: 1,
  kind: 'aird-chat-e2e-identity',
  username: 'ana',
  exported_at: '2026-12-01T09:30:00Z',
  publicJwk: {},
  privateJwk: {},
  kid: 'k1',
};

beforeEach(() => {
  me.value = 'ana';
  conversations.value = [
    conv('g1', 'group', [member('ana'), member('ben'), member('cleo'), member('dan', 0)], 'Q3 planning'),
    conv('d-ben', 'dm', [member('ana'), member('ben')]),
  ];
  vi.mocked(chatApi.conversations).mockImplementation(() => Promise.resolve({ conversations: [...conversations.value] }));
  vi.mocked(e2eSupported).mockReturnValue(true);
  vi.mocked(callsEnabled).mockReturnValue(true);
  shell.plugins = {};
  vi.mocked(loadOneDriveKeyBackup).mockResolvedValue(null);
  writeRaw('aird.chat.e2e.backupAt', null, 'local');
  render(
    <>
      <ChatDialogHost />
      <DialogHost />
      <Toaster />
    </>,
  );
});

afterEach(() => {
  closeChatDialogs();
  toasts.value = [];
});

describe('key backup', () => {
  it('explains the key, downloads the file and shows when it was saved', async () => {
    vi.mocked(downloadKeyBackup).mockImplementation(() => {
      writeRaw('aird.chat.e2e.backupAt', BUNDLE.exported_at, 'local');
      return Promise.resolve(BUNDLE);
    });
    act(() => {
      void openKeyBackup();
    });
    await screen.findByRole('heading', { name: 'Encryption key' });
    expect(screen.getByText(/The server keeps each chat's key for the people in it/)).toBeTruthy();
    expect(screen.queryByText(/end-to-end/)).toBeNull();
    expect(screen.getByText(/It has no password/)).toBeTruthy();
    expect(screen.getByText('No backup has been made from this browser yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download key file' }));
    expect(await screen.findByText('Key file saved. Store it somewhere safe.')).toBeTruthy();
    expect(screen.getByText(/^Last backup from this browser: /)).toBeTruthy();
  });

  it("refuses someone else's key file", async () => {
    act(() => {
      void openKeyBackup();
    });
    const input = await screen.findByTestId('key-file-input');
    const file = new File([JSON.stringify({ ...BUNDLE, username: 'ben' })], 'aird-chat-e2e-key-ben.json', { type: 'application/json' });
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByText('That key file belongs to ben. Sign in as ben to use it.')).toBeTruthy();
    expect(importKeyBackup).not.toHaveBeenCalled();
  });

  it('refuses a file that is not a key file', async () => {
    act(() => {
      void openKeyBackup();
    });
    const input = await screen.findByTestId('key-file-input');
    fireEvent.change(input, { target: { files: [new File(['not json'], 'notes.json')] } });
    expect(await screen.findByText("That isn't a chat key file.")).toBeTruthy();
  });

  it("says so when OneDrive couldn't load, and the key file still works", async () => {
    shell.plugins = { onedrive_browser: true };
    act(() => {
      void openKeyBackup();
    });
    expect(await screen.findByText("OneDrive couldn't be loaded. You can still download the key file, and restore from a file.")).toBeTruthy();
    expect(document.querySelector('a[href^="/chat"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Download key file' })).toBeTruthy();
  });

  it('restores the key from a file, says so, then reloads the page', async () => {
    vi.mocked(importKeyBackup).mockResolvedValue(undefined);
    act(() => {
      void openKeyBackup();
    });
    const input = await screen.findByTestId('key-file-input');
    fireEvent.change(input, { target: { files: [new File([JSON.stringify(BUNDLE)], 'key.json', { type: 'application/json' })] } });
    expect(await screen.findByText('Key restored. Reloading…')).toBeTruthy();
    expect(importKeyBackup).toHaveBeenCalledWith(BUNDLE, 'ana');
    await waitFor(() => expect(reloadPage).toHaveBeenCalled(), { timeout: 2500 });
  });

  it('backs up to OneDrive and restores from it, for people who have it', async () => {
    shell.plugins = { onedrive_browser: true };
    const drive = oneDriveDrive(true);
    vi.mocked(loadOneDriveKeyBackup).mockResolvedValue(drive);
    vi.mocked(drive.backup).mockImplementation(() => {
      writeRaw('aird.chat.e2e.backupAt', BUNDLE.exported_at, 'local');
      return Promise.resolve(true);
    });
    act(() => {
      void openKeyBackup();
    });
    const backup = await screen.findByRole('button', { name: 'Back up to OneDrive/Aird/chat-keys' });
    await waitFor(() => expect(backup.hasAttribute('disabled')).toBe(false));
    fireEvent.click(backup);
    expect(await screen.findByText('Key saved to OneDrive/Aird/chat-keys.')).toBeTruthy();
    expect(screen.getByText(/^Last backup from this browser: /)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Restore from OneDrive/Aird/chat-keys' }));
    expect(await screen.findByText('Key restored. Reloading…')).toBeTruthy();
    expect(drive.restore).toHaveBeenCalledWith('ana');
    // The page is reloading: the dialog stays, whichever way someone tries to close it.
    const [corner, footer] = screen.getAllByRole('button', { name: 'Close' });
    expect(footer?.hasAttribute('disabled')).toBe(true);
    if (corner) fireEvent.click(corner);
    expect(screen.getByRole('heading', { name: 'Encryption key' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open classic chat' })).toBeNull();
  });

  it('signs in to OneDrive with the dialog closed, then opens it again', async () => {
    shell.plugins = { onedrive_browser: true };
    const signedOut = oneDriveDrive(false);
    const signedIn = oneDriveDrive(true);
    vi.mocked(loadOneDriveKeyBackup).mockResolvedValueOnce(signedOut).mockResolvedValueOnce(signedIn);
    let dialogsOpen = -1;
    vi.mocked(signInToOneDrive).mockImplementation(() => {
      dialogsOpen = screen.queryAllByRole('button', { name: 'Sign in to OneDrive' }).length;
      return Promise.resolve(true);
    });
    act(() => {
      void openKeyBackup();
    });
    expect(await screen.findByText("You're not signed in to OneDrive in this browser.")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Back up to OneDrive/Aird/chat-keys' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Restore from OneDrive/Aird/chat-keys' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to OneDrive' }));
    await waitFor(() => expect(signInToOneDrive).toHaveBeenCalled());
    await waitFor(() => expect(loadOneDriveKeyBackup).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back up to OneDrive/Aird/chat-keys' }).hasAttribute('disabled')).toBe(false));
    expect(screen.queryByText("You're not signed in to OneDrive in this browser.")).toBeNull();
    // The first dialog had gone before OneDrive's sign-in began.
    expect(dialogsOpen).toBe(0);
  });

  it('shows the sign-in again when OneDrive turns out to be signed out', async () => {
    shell.plugins = { onedrive_browser: true };
    const drive = oneDriveDrive(true);
    vi.mocked(drive.backup).mockResolvedValue(false);
    vi.mocked(loadOneDriveKeyBackup).mockResolvedValue(drive);
    act(() => {
      void openKeyBackup();
    });
    const backup = await screen.findByRole('button', { name: 'Back up to OneDrive/Aird/chat-keys' });
    await waitFor(() => expect(backup.hasAttribute('disabled')).toBe(false));
    fireEvent.click(backup);
    expect(await screen.findByRole('button', { name: 'Sign in to OneDrive' })).toBeTruthy();
  });

  it('says what went wrong when the key is not in OneDrive', async () => {
    shell.plugins = { onedrive_browser: true };
    const drive = oneDriveDrive(true);
    vi.mocked(drive.restore).mockRejectedValue(new Error('Could not find aird-chat-e2e-key-ana.json in Aird/chat-keys'));
    vi.mocked(loadOneDriveKeyBackup).mockResolvedValue(drive);
    act(() => {
      void openKeyBackup();
    });
    const restore = await screen.findByRole('button', { name: 'Restore from OneDrive/Aird/chat-keys' });
    await waitFor(() => expect(restore.hasAttribute('disabled')).toBe(false));
    fireEvent.click(restore);
    expect(await screen.findByText('Could not find aird-chat-e2e-key-ana.json in Aird/chat-keys')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Close' }).at(-1)?.hasAttribute('disabled')).toBe(false);
  });

  it('leaves OneDrive out for people without it', async () => {
    act(() => {
      void openKeyBackup();
    });
    await screen.findByRole('heading', { name: 'Encryption key' });
    expect(screen.queryByRole('button', { name: /OneDrive/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open classic chat' })).toBeNull();
    expect(loadOneDriveKeyBackup).not.toHaveBeenCalled();
  });

  it("can't back up where the browser can't encrypt", async () => {
    vi.mocked(e2eSupported).mockReturnValue(false);
    act(() => {
      void openKeyBackup();
    });
    await screen.findByRole('heading', { name: 'Encryption key' });
    expect(screen.getByRole('button', { name: 'Download key file' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('alert').textContent).toMatch(/secure \(https\) connection/);
  });
});

describe('group call', () => {
  it('rings the people ticked, with the mode chosen, inside the click', async () => {
    let finished = false;
    act(() => {
      void openGroupCall('g1').then(() => (finished = true));
    });
    await screen.findByRole('heading', { name: 'Group call' });
    // Everyone who joined, except me; invited people can't be rung yet.
    const ben = screen.getByRole<HTMLInputElement>('checkbox', { name: /Ben/ });
    const cleo = screen.getByRole<HTMLInputElement>('checkbox', { name: /Cleo/ });
    expect(ben.checked && cleo.checked).toBe(true);
    expect(screen.queryByRole('checkbox', { name: /Dan/ })).toBeNull();
    fireEvent.click(cleo);
    fireEvent.click(screen.getByRole('radio', { name: 'Voice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start call (1)' }));
    // Synchronously: no await between the click and the engine.
    expect(startGroupCall).toHaveBeenCalledWith('audio', ['ben']);
    await waitFor(() => expect(finished).toBe(true));
  });

  it('cannot start with no one ticked', async () => {
    act(() => {
      void openGroupCall('g1');
    });
    const everyone = await screen.findByRole('checkbox', { name: 'Everyone (2)' });
    fireEvent.click(everyone);
    expect(screen.getByRole('button', { name: 'Start call (0)' }).hasAttribute('disabled')).toBe(true);
  });

  it('says when calls are off', async () => {
    vi.mocked(callsEnabled).mockReturnValue(false);
    act(() => {
      void openGroupCall('g1');
    });
    expect(await screen.findByText('Calls are turned off for your account.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start call (2)' }).hasAttribute('disabled')).toBe(true);
  });
});

describe('image viewer', () => {
  const images = [
    { url: '/files/a.png', name: 'a.png' },
    { url: '/files/b.png', name: 'b.png' },
    { url: '/files/c.png', name: 'c.png' },
  ];

  it('steps with the arrow keys and the buttons, and downloads the one shown', async () => {
    act(() => openImageViewer(images, 1));
    await screen.findByRole('heading', { name: 'b.png' });
    expect(screen.getByRole('img', { name: 'b.png' })).toBeTruthy();
    expect(screen.getByText('2 of 3')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(await screen.findByRole('heading', { name: 'c.png' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next image' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Previous image' }));
    expect(await screen.findByRole('heading', { name: 'b.png' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Home' });
    expect(await screen.findByRole('heading', { name: 'a.png' })).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Download' });
    expect(link.getAttribute('href')).toBe('/files/a.png');
    expect(link.getAttribute('download')).toBe('a.png');
  });

  it('closes with Escape', async () => {
    act(() => openImageViewer(images, 0));
    const heading = await screen.findByRole('heading', { name: 'a.png' });
    const dialog = heading.closest('dialog');
    expect(dialog).toBeTruthy();
    fireEvent(dialog as HTMLDialogElement, new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'a.png' })).toBeNull());
  });

  it('shows when an image fails to load', async () => {
    act(() => openImageViewer(images, 0));
    fireEvent.error(await screen.findByRole('img', { name: 'a.png' }));
    expect(await screen.findByText("This image couldn't be loaded.")).toBeTruthy();
  });

  describe('a tall picture in a small room', () => {
    let restore: (() => void) | null = null;

    beforeEach(() => {
      const saved = ['clientWidth', 'clientHeight'].map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const);
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 });
      restore = () => {
        for (const [name, descriptor] of saved) {
          if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
          else Reflect.deleteProperty(HTMLElement.prototype, name);
        }
      };
    });

    afterEach(() => restore?.());

    async function loaded(): Promise<HTMLImageElement> {
      act(() => openImageViewer([{ url: '/files/tall.jpg', name: 'tall.jpg' }], 0));
      const img = await screen.findByRole<HTMLImageElement>('img', { name: 'tall.jpg' });
      Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1080 });
      Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 2400 });
      fireEvent.load(img);
      await waitFor(() => expect(img.style.height).toBe('600px'));
      return img;
    }

    it('shows the whole picture, fitted to the screen', async () => {
      const img = await loaded();
      expect(img.style.width).toBe('270px');
      expect(screen.getByText('25%')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Zoom out' }).hasAttribute('disabled')).toBe(true);
    });

    it('zooms in and out with the buttons and keys, and fits again', async () => {
      const img = await loaded();
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
      await waitFor(() => expect(img.style.height).toBe('900px'));
      expect(screen.getByText('38%')).toBeTruthy();
      fireEvent.keyDown(document, { key: '+' });
      await waitFor(() => expect(img.style.height).toBe('1350px'));
      fireEvent.keyDown(document, { key: '-' });
      await waitFor(() => expect(img.style.height).toBe('900px'));
      fireEvent.click(screen.getByRole('button', { name: 'Fit' }));
      await waitFor(() => expect(img.style.height).toBe('600px'));
      fireEvent.keyDown(document, { key: '+' });
      fireEvent.keyDown(document, { key: '0' });
      await waitFor(() => expect(img.style.height).toBe('600px'));
    });
  });

  it('works out fit, zoom about a point, and the edges', () => {
    const tall = { w: 1080, h: 2400 };
    const room = { w: 400, h: 600 };
    expect(fitScale(tall, room)).toBe(0.25);
    expect(fitScale({ w: 100, h: 100 }, room)).toBe(1);
    expect(maxScale(tall, 0.25)).toBe(5);
    expect(zoomTo(null, 0.2, { x: 0, y: 0 }, tall, room)).toBeNull();
    // The point under the pointer stays put: 100 px right of the middle, at 2x the fit.
    const view = zoomTo(null, 0.5, { x: 100, y: 0 }, tall, room);
    expect(view).toEqual({ scale: 0.5, x: -70, y: 0 });
    // It can't be dragged past its edges.
    expect(keepInside({ scale: 0.5, x: 500, y: -900 }, tall, room)).toEqual({ scale: 0.5, x: 70, y: -300 });
    expect(zoomTo(null, 100, { x: 0, y: 0 }, tall, room)?.scale).toBe(5);
    expect(wheelFactor({ deltaY: -100, deltaMode: 0, ctrlKey: false })).toBeGreaterThan(1);
    expect(wheelFactor({ deltaY: 3, deltaMode: 1, ctrlKey: false })).toBeLessThan(1);
  });

  it('maps keys to steps, mirrored for right-to-left text', () => {
    expect(viewerStep('ArrowRight', 0, 3)).toBe(1);
    expect(viewerStep('ArrowLeft', 0, 3)).toBe(0);
    expect(viewerStep('End', 0, 3)).toBe(2);
    expect(viewerStep('ArrowLeft', 0, 3, true)).toBe(1);
    expect(viewerStep('Enter', 0, 3)).toBeNull();
  });
});

describe('message search', () => {
  it('searches the server and this browser, and opens the hit picked', async () => {
    vi.mocked(chatApi.search).mockResolvedValue({
      results: [{ ...message('s1', 'g1', 'ben', 'Lunch at noon?'), snippet: 'Lunch at noon?' }],
    });
    const loaded = thread('d-ben');
    loaded.status.value = 'ready';
    loaded.messages.value = [message('e1', 'd-ben', 'ana', '', true)];
    texts.value = new Map([['e1', { body: 'Our <b>lunch</b> plans for Friday', state: 'ok', stamp: '2026-12-01T10:00:00Z' }]]);

    let hit: ChatSearchHit | null | undefined;
    act(() => {
      void openChatSearch().then((value) => (hit = value));
    });
    const input = await screen.findByRole('combobox', { name: 'Search all chats' });
    expect(screen.getByText(/Encrypted messages can't be searched on the server/)).toBeTruthy();
    fireEvent.input(input, { target: { value: 'l' } });
    expect(screen.getByText('Type at least 2 characters.')).toBeTruthy();
    fireEvent.input(input, { target: { value: 'lunch' } });
    expect(await screen.findByText('Lunch at noon?')).toBeTruthy();
    expect(chatApi.search).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Our lunch plans for Friday')).toBeTruthy();
    expect(screen.getByText('Opened in this browser')).toBeTruthy();
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.getByText('Q3 planning')).toBeTruthy();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(hit).toEqual({ conversationId: 'g1', messageId: 's1' }));
  });

  it('says when nothing was found, and offers to try again after a failure', async () => {
    vi.mocked(chatApi.search).mockRejectedValueOnce(new Error('Search is down')).mockResolvedValue({ results: [] });
    act(() => {
      void openChatSearch();
    });
    const input = await screen.findByRole('combobox', { name: 'Search all chats' });
    fireEvent.input(input, { target: { value: 'zebra' } });
    expect(await screen.findByText(/Search is down/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No messages found')).toBeTruthy();
  });

  it('cuts a long text around the match', () => {
    const text = `${'a'.repeat(50)}needle${'b'.repeat(100)}`;
    const cut = excerpt(text, 50, 6);
    expect(cut.startsWith('…')).toBe(true);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut).toContain('needle');
  });
});
