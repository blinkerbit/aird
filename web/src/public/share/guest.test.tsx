// The shared-link pages: what the server's page holds, the file list, the
// access code, the notices and the guest P2P page.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Http } from '@engine/guest';
import { EngineError } from '@engine/guest';
import { formatSize } from '@lib/files';
import { readRaw, writeRaw } from '@lib/storage';
import { fileUrl, loginUrl, setHttp } from './api';
import type { GuestBoot, ShareInfo } from './boot';
import { readBoot, readShare } from './boot';
import { baseName, commonFolder, groupByFolder, previewKind, sortFiles } from './files';
import { GuestApp } from './GuestApp';
import { progressText } from './p2p/P2PView';
import { downloadAll, expiryDate, ListView } from './ListView';
import { codeKey, VerifyView } from './VerifyView';

function page(attrs: Record<string, string>, blocks: Record<string, unknown> = {}): HTMLElement {
  const root = document.createElement('div');
  root.id = 'app';
  for (const [key, value] of Object.entries(attrs)) root.dataset[key] = value;
  document.body.append(root);
  for (const [id, data] of Object.entries(blocks)) {
    const script = document.createElement('script');
    script.id = id;
    script.type = 'application/json';
    script.textContent = JSON.stringify(data);
    document.body.append(script);
  }
  return root;
}

function share(more: Partial<ShareInfo> = {}): ShareInfo {
  return {
    id: 'abc123',
    kind: 'static',
    tag: '',
    expires: '',
    canEdit: false,
    signedIn: false,
    owner: '',
    files: [
      { path: 'Trip/day1/beach.jpg', size: 2048, modified: 1_700_000_000 },
      { path: 'Trip/day1/notes.txt', size: 10, modified: 1_700_000_100 },
      { path: 'Trip/day2/map.pdf', size: 4096, modified: 1_600_000_000 },
      { path: 'Trip/old.zip', size: null, modified: null },
    ],
    ...more,
  };
}

/** A fake client for the verify POST. */
function fakeHttp(answer: (url: string, body: unknown) => unknown): Http {
  const post = vi.fn((url: string, body?: unknown) => {
    try {
      return Promise.resolve(answer(url, body));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  const fail = () => Promise.reject(new Error('not used'));
  return { post, get: fail, put: fail, patch: fail, del: fail, request: fail, xsrf: () => 'x' } as unknown as Http;
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  setHttp(null);
  writeRaw(codeKey('abc123'), null, 'session');
});

describe('the page the server sent', () => {
  it('reads the list view, its files and the files-json block aird-cli reads', () => {
    const root = page(
      { view: 'list', share: 'abc123' },
      {
        'files-json': ['a.txt', 'b/c.txt'],
        'share-json': { v: 1, id: 'abc123', kind: 'dynamic', expires: '2030-01-01T00:00:00', canEdit: true, signedIn: true, owner: 'ana', files: [{ path: 'a.txt', size: 3, modified: 5 }, { path: 'b/c.txt', size: null, modified: null }] },
      },
    );
    const boot = readBoot(root, document);
    expect(boot.view).toBe('list');
    expect(boot.share).toMatchObject({ id: 'abc123', kind: 'dynamic', canEdit: true, owner: 'ana' });
    expect(boot.share?.files).toEqual([
      { path: 'a.txt', size: 3, modified: 5 },
      { path: 'b/c.txt', size: null, modified: null },
    ]);
  });

  it('falls back to files-json alone, and refuses odd ids', () => {
    expect(readShare('x', null, ['a', 7, '']).files).toEqual([{ path: 'a', size: 0, modified: null }]);
    expect(readBoot(page({ view: 'list', share: '../etc' }), document).view).toBe('missing');
    expect(readBoot(page({ view: 'nonsense', share: 'abc' }), document).view).toBe('missing');
    const p2p = readBoot(page({ view: 'p2p', room: 'abcdefghij', error: 'requires_login' }), document);
    expect(p2p).toMatchObject({ view: 'p2p', room: 'abcdefghij', roomError: 'requires_login' });
    expect(readBoot(page({ view: 'p2p', room: 'x y' }), document).room).toBeNull();
  });
});

describe('files', () => {
  it('groups, sorts and names', () => {
    const files = share().files;
    expect(commonFolder(files.map((one) => one.path))).toBe('Trip');
    expect(commonFolder(['a.txt', 'b/c.txt'])).toBe('');
    expect(groupByFolder(sortFiles(files, 'name')).map((group) => [group.folder, group.files.length])).toEqual([
      ['Trip', 1],
      ['Trip/day1', 2],
      ['Trip/day2', 1],
    ]);
    expect(sortFiles(files, 'largest').map((one) => baseName(one.path))).toEqual(['map.pdf', 'beach.jpg', 'notes.txt', 'old.zip']);
    expect(sortFiles(files, 'newest')[0]?.path).toBe('Trip/day1/notes.txt');
    expect(previewKind('a/B.JPG')).toBe('image');
    expect(previewKind('x.pdf')).toBe('pdf');
    expect(previewKind('page.html')).toBeNull();
    expect(previewKind('logo.svg')).toBeNull();
    expect(previewKind('.bashrc')).toBeNull();
  });

  it('links files the way the server serves them', () => {
    expect(fileUrl('abc', 'Trip/day 1/a#b.jpg', 'download')).toBe('/shared/abc/file/Trip/day%201/a%23b.jpg?download=1');
    expect(fileUrl('abc', 'x.pdf', 'raw')).toBe('/shared/abc/file/x.pdf?mode=raw');
    expect(loginUrl('/shared/abc')).toBe('/login?next=%2Fshared%2Fabc');
    expect(expiryDate('2030-01-02T03:04:05')).toBe(Date.UTC(2030, 0, 2, 3, 4, 5));
    expect(expiryDate('2030-01-02T03:04:05+01:00')).toBe(Date.UTC(2030, 0, 2, 2, 4, 5));
    expect(expiryDate('')).toBeNull();
  });

  it('downloads one file after another', () => {
    vi.useFakeTimers();
    try {
      const clicks: string[] = [];
      downloadAll('abc', ['a.txt', 'b/c.txt'], (url, name) => clicks.push(`${name} ${url}`));
      expect(clicks).toEqual([]);
      vi.advanceTimersByTime(0);
      expect(clicks).toEqual(['a.txt /shared/abc/file/a.txt?download=1']);
      vi.advanceTimersByTime(450);
      expect(clicks).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the file list', () => {
  it('shows folders, sizes, what is gone, and finds files', () => {
    render(<ListView share={share()} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Trip' })).toBeTruthy();
    expect(screen.getByText(`3 files, ${formatSize(6154)}`)).toBeTruthy();
    expect(screen.getByText('No longer available')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Download map.pdf' }).getAttribute('href')).toBe('/shared/abc123/file/Trip/day2/map.pdf?download=1');
    expect(screen.queryByRole('link', { name: 'Download old.zip' })).toBeNull();
    // PDFs open in a new tab; pictures over the list.
    expect(screen.getByRole('link', { name: 'map.pdf' }).getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('button', { name: 'beach.jpg' })).toBeTruthy();

    fireEvent.input(screen.getByRole('searchbox', { name: 'Search files' }), { target: { value: 'map' } });
    expect(screen.queryByText('beach.jpg')).toBeNull();
    expect(screen.getByText('map.pdf')).toBeTruthy();
  });

  it('folds a folder and picks files to download', () => {
    render(<ListView share={share()} />);
    const fold = screen.getByRole('button', { name: /day1/ });
    fireEvent.click(fold);
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('notes.txt')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select map.pdf' }));
    expect(screen.getByRole('button', { name: 'Download 1 file' })).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    expect(screen.getByRole('button', { name: 'Download 3 files' })).toBeTruthy();
  });

  it('shows a picture over the list', async () => {
    render(<ListView share={share()} />);
    fireEvent.click(screen.getByRole('button', { name: 'beach.jpg' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('img', { name: 'beach.jpg' }).getAttribute('src')).toBe('/shared/abc123/file/Trip/day1/beach.jpg?mode=raw');
  });

  it('tells editors they can change it, and names tag shares', () => {
    render(<ListView share={share({ canEdit: true, signedIn: true, owner: 'ana', kind: 'tag', tag: 'Holiday' })} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Files tagged Holiday' })).toBeTruthy();
    expect(screen.getByText('Shared by ana')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Manage' }).getAttribute('href')).toBe('/share?id=abc123');
  });
});

describe('the access code', () => {
  it('says when the code is wrong, then opens the share and keeps the code for this tab', async () => {
    const go = vi.fn();
    let tries = 0;
    setHttp(
      fakeHttp((url, body) => {
        expect(url).toBe('/shared/abc123/verify');
        tries += 1;
        if ((body as { token: string }).token !== 'right') throw new EngineError({ code: 'forbidden', status: 403, message: 'Invalid token' });
        return { success: true };
      }),
    );
    render(<VerifyView sid="abc123" go={go} />);
    const field = screen.getByLabelText('Access code');
    fireEvent.input(field, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText("That code isn't right. Check it and try again.")).toBeTruthy();
    fireEvent.input(field, { target: { value: ' right ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(go).toHaveBeenCalledWith('/shared/abc123'));
    expect(tries).toBe(2);
    expect(readRaw(codeKey('abc123'), 'session')).toBe('right');
  });

  it('tries the code this tab used before, and forgets it when it no longer works', async () => {
    writeRaw(codeKey('abc123'), 'old', 'session');
    setHttp(
      fakeHttp(() => {
        throw new EngineError({ code: 'forbidden', status: 403, message: 'Invalid token' });
      }),
    );
    const go = vi.fn();
    render(<VerifyView sid="abc123" go={go} />);
    expect(await screen.findByLabelText('Access code')).toBeTruthy();
    expect(go).not.toHaveBeenCalled();
    expect(readRaw(codeKey('abc123'), 'session')).toBeNull();
  });

  it('says to wait after too many tries', async () => {
    setHttp(
      fakeHttp(() => {
        throw new EngineError({ code: 'rate_limited', status: 429, message: 'Too many attempts' });
      }),
    );
    render(<VerifyView sid="abc123" go={vi.fn()} />);
    fireEvent.input(screen.getByLabelText('Access code'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText('Too many tries. Wait a few minutes, then try again.')).toBeTruthy();
  });
});

describe('notices and P2P', () => {
  it('says how far a transfer is, how fast, and how long is left', () => {
    expect(progressText({ id: 'f', name: 'a', size: 4096, done: 1024, speed: 0 })).toBe(`${formatSize(1024)} of ${formatSize(4096)}`);
    expect(progressText({ id: 'f', name: 'a', size: 4096, done: 1024, speed: 1024 })).toBe(`${formatSize(1024)} of ${formatSize(4096)} · ${formatSize(1024)}/s · about 3 seconds left`);
  });

  const boot = (more: Partial<GuestBoot>): GuestBoot => ({ view: 'missing', sid: 'abc123', share: null, room: null, roomError: null, ...more });

  it('explains links that do not open', () => {
    const { unmount } = render(<GuestApp boot={boot({ view: 'people' })} />);
    expect(screen.getByRole('heading', { name: 'Shared with specific people' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login?next=%2Fshared%2Fabc123');
    unmount();
    render(<GuestApp boot={boot({ view: 'expired' })} />);
    expect(screen.getByRole('heading', { name: 'This link has expired' })).toBeTruthy();
  });

  it('explains a P2P link that needs an account, with a way to sign in', async () => {
    // A browser with WebRTC, and a server that never answers.
    vi.stubGlobal('RTCPeerConnection', class {});
    vi.stubGlobal(
      'WebSocket',
      class {
        binaryType = 'blob';
        onopen = null;
        onclose = null;
        onmessage = null;
        send(): void {}
        close(): void {}
      },
    );
    render(<GuestApp boot={boot({ view: 'p2p', sid: '', room: 'abcdefghij', roomError: 'requires_login' })} />);
    expect(await screen.findByText(/only lets people with an Aird account receive/)).toBeTruthy();
    const signIn = screen.getAllByRole('link').find((link) => link.textContent?.includes('Sign in') && link.classList.contains('btn'));
    expect(signIn?.getAttribute('href')).toBe('/login?next=%2Fp2p%3Froom%3Dabcdefghij');
  });
});
