// Files as references ('~/' tokens) against a fake server: the suggestions
// (recent files when nothing is typed), the short names, the copy others may
// see, "Go to Files", the peek and the large view for the owner and through a
// shared copy, and "Find by name" for a file renamed outside Aird.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefOption, RefToken, ResolvedRef } from '@contracts/refs';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { Toaster, toasts } from '@kit/toast';
import { configureRefs, type RefsHttp } from '@lib/refs/config';
import type { FullKindDef } from '@lib/refs/registry';
import manifest from './manifest';
import defs, { fileHref, fileSubtitle, optionOf, toFound, type FileKindDef } from './refs';
import FilePeek, { FileView, FindByName } from './refs/peek';

vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), useMe: () => null }));

const STAMP = Date.UTC(2026, 11, 1, 9);

const kind = defs[0] as FileKindDef & FullKindDef;
const signal = () => new AbortController().signal;

function raw(body: BodyInit): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with something other than JSON
  throw new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
}

function notFound(): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with an error
  throw new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
}

const own = (path: string, more: Partial<ResolvedRef> = {}): ResolvedRef => ({
  kind: 'file',
  name: 'q3-ab12',
  state: 'ok',
  canOpen: true,
  title: path.split('/').pop() ?? path,
  owner: 'ana',
  entity: { kind: 'files.path', id: path, url: `/files/${path}` },
  ...more,
});

const shared = (more: Partial<ResolvedRef> = {}): ResolvedRef => ({
  kind: 'file',
  name: 'q3-ab12',
  state: 'ok',
  canOpen: true,
  title: 'photo.png',
  owner: 'ana',
  shareId: 's1',
  entity: { kind: 'files.path', id: 'Trips/photo.png', url: '/r/~/q3-ab12' },
  ...more,
});

let refs: FakeRefs | null = null;

/** A refs server that also serves one shared copy (as /api/refs/shares/<id> does). */
function sharedCopy(snapshot: Record<string, unknown>, user = 'ben'): void {
  const http: RefsHttp = {
    get: <T,>(url: string) =>
      url === '/api/refs/shares/s1' ? Promise.resolve({ id: 's1', kind: 'file', name: 'q3-ab12', owner: 'ana', snapshot } as T) : Promise.reject(Object.assign(new Error('not found'), { code: 'not_found' })),
    post: <T,>() => Promise.resolve({} as T),
    del: <T,>() => Promise.resolve({} as T),
  };
  configureRefs({ http, user, loadKinds: () => Promise.resolve([]), offKinds: () => Promise.resolve(new Map()) });
}

beforeEach(() => {
  toasts.value = [];
  refs = setupFakeRefs({ kinds: [kind] });
});

afterEach(() => {
  cleanup();
  refs?.cleanup();
  refs = null;
  stopEngine();
  vi.restoreAllMocks();
  toasts.value = [];
});

describe('the file kind', () => {
  it('is declared by the Files manifest', async () => {
    expect(manifest.refs).toBeTypeOf('function');
    const loaded = await manifest.refs?.();
    expect(loaded?.map((def) => def.kind)).toEqual(['file']);
    expect(kind.label).toBe('core.refs.kind.file');
    expect(kind.icon).toBe('file');
  });

  it('suggests recent files when nothing is typed, and matches by name otherwise', async () => {
    const { server } = startTestEngine();
    const asked: string[] = [];
    server.route('GET', '/api/next/files/find', ({ url }) => {
      asked.push(`${url.searchParams.get('q')}|${url.searchParams.get('limit')}`);
      return {
        files: [
          { path: 'Work/Q3 report.pdf', name: 'Q3 report.pdf', size: 1536, modified: STAMP, folder: 'Work' },
          { path: 'notes.txt', name: 'notes.txt', size: 5, modified: STAMP, folder: '' },
          { name: 'no path' },
        ],
        partial: false,
      };
    });
    const recent = await kind.search('', { limit: 8, signal: signal() });
    expect(recent.map((option) => option.id)).toEqual(['Work/Q3 report.pdf', 'notes.txt']);
    expect(recent[0]).toMatchObject({ kind: 'file', title: 'Q3 report.pdf', subtitle: 'Work · 1.5 KB', icon: 'file-text', personal: true });
    expect(recent[1]?.subtitle).toBe('Your files · 5 B');
    await kind.search('  q3 report ', { limit: 5, signal: signal() });
    expect(asked).toEqual(['|8', 'q3 report|5']);
  });

  it('gets its short name from the server, and its copy is the path', async () => {
    const option: RefOption = { kind: 'file', id: 'Work/Q3 report.pdf', title: 'Q3 report.pdf', personal: true };
    await expect(kind.name(option)).resolves.toBe('Work/Q3 report.pdf-ab12');
    expect(refs?.calls.find((call) => call.url === '/api/refs/names')?.body).toMatchObject({ kind: 'file', id: 'Work/Q3 report.pdf' });
    await expect(kind.snapshot?.(option)).resolves.toEqual({ path: 'Work/Q3 report.pdf' });
  });

  it('goes to the file in Files for its owner, and to the shared page for anyone else', () => {
    expect(fileHref(own('Work/Q3 report.pdf'))).toBe('/files/Work/Q3%20report.pdf');
    expect(fileHref(shared())).toBe('/r/~/q3-ab12');
  });

  it('reads what the server finds defensively', () => {
    expect(toFound({ path: '/Work//a.pdf/', size: 'big' })).toEqual({ path: 'Work/a.pdf', name: 'a.pdf', size: 0, modified: 0, folder: 'Work' });
    expect(toFound({ name: 'x' })).toBeNull();
    expect(toFound('nope')).toBeNull();
    expect(optionOf({ path: 'film.mp4', name: 'film.mp4', size: 0, modified: 0, folder: '' }).icon).toBe('film');
    expect(fileSubtitle({ folder: 'A/B', size: 2048 })).toBe('A/B · 2.0 KB');
  });
});

describe('the peek', () => {
  it('shows your file with its folder, size, date and Download', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/next/files/stat', ({ url }) =>
      url.searchParams.get('path') === 'Work/notes.txt' ? { path: 'Work/notes.txt', name: 'notes.txt', size: 5, modified: STAMP, folder: 'Work' } : notFound(),
    );
    render(<FilePeek item={own('Work/notes.txt')} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('notes.txt')).toBeTruthy();
    expect(screen.getByText('Work · 5 B')).toBeTruthy();
    expect(screen.getByText(/^Changed /)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Download/ })).toBeTruthy();
  });

  it('shows a thumbnail for your picture', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/next/files/stat', () => ({ path: 'Trips/beach.jpg', name: 'beach.jpg', size: 900, modified: STAMP, folder: 'Trips' }));
    const { container } = render(<FilePeek item={own('Trips/beach.jpg')} onOpenLarge={() => undefined} />);
    await screen.findByText('beach.jpg');
    const img = container.querySelector('img.files-ref-thumb');
    expect(img?.getAttribute('src')).toContain('/api/file-thumbs?path=Trips%2Fbeach.jpg&size=256');
  });

  it('says the file moved or was deleted when it is not there', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/next/files/stat', () => notFound());
    render(<FilePeek item={own('gone.txt')} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('Moved or deleted file')).toBeTruthy();
  });

  it('shows someone else’s file through the copy shared with the place', async () => {
    startTestEngine();
    sharedCopy({ path: 'Trips/photo.png', name: 'photo.png', size: 2048 });
    const { container } = render(<FilePeek item={shared()} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('photo.png')).toBeTruthy();
    expect(screen.getByText('Shared by ana · 2.0 KB')).toBeTruthy();
    const link = screen.getByRole('link', { name: /Download/ });
    expect(link.getAttribute('href')).toBe('/api/refs/shares/s1/files/0');
    expect(link.getAttribute('download')).toBe('photo.png');
    expect(container.querySelector('img.files-ref-thumb')?.getAttribute('src')).toBe('/api/refs/shares/s1/files/0');
  });
});

describe('the large view', () => {
  it('opens your text file in Files’ viewer', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/next/files/stat', () => ({ path: 'notes.txt', name: 'notes.txt', size: 23, modified: STAMP, folder: '' }));
    server.route('GET', '/files/notes.txt', () => raw('first line\nsecond line\n'));
    render(<FileView item={own('notes.txt')} onClose={() => undefined} />);
    // The viewer draws only the lines in view (happy-dom has no layout): it read both.
    expect(await screen.findByRole('document', { name: 'Contents of notes.txt' })).toBeTruthy();
    expect(await screen.findByText('2 lines · 23 B')).toBeTruthy();
  });

  it('shows someone else’s text from the shared copy', async () => {
    const { server } = startTestEngine();
    server.route('GET', '/api/refs/shares/s1/files/0', () => raw('shared words\n'));
    sharedCopy({ path: 'notes.txt', name: 'notes.txt', size: 13 });
    const { container } = render(<FileView item={shared({ title: 'notes.txt' })} onClose={() => undefined} />);
    await waitFor(() => expect(container.querySelector('.files-ref-text pre')?.textContent).toBe('shared words\n'));
    expect(screen.getByRole('link', { name: /Download/ }).getAttribute('href')).toBe('/api/refs/shares/s1/files/0');
  });
});

describe('Find by name', () => {
  const token: RefToken = { kind: 'file', name: 'q3-ab12' };
  const gone: ResolvedRef = { kind: 'file', name: 'q3-ab12', state: 'gone', canOpen: false, title: 'Q3 report.pdf', owner: 'ana' };

  it('looks for your files by the old name and points the reference at the one picked', async () => {
    const { server } = startTestEngine();
    const looked: string[] = [];
    server.route('GET', '/api/next/files/find', ({ url }) => {
      looked.push(url.searchParams.get('q') ?? '');
      return { files: [{ path: 'Archive/Q3 report.pdf', name: 'Q3 report.pdf', size: 10, modified: STAMP, folder: 'Archive' }] };
    });
    const relinked: unknown[] = [];
    server.route('POST', '/api/next/files/relink', ({ body }) => {
      relinked.push(body);
      return { name: 'q3-ab12', path: 'Archive/Q3 report.pdf', title: 'Q3 report.pdf' };
    });
    render(
      <>
        <FindByName token={token} item={gone} />
        <Toaster />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Find by name/ }));
    const list = await screen.findByRole('list');
    expect(looked).toEqual(['Q3 report.pdf']);
    fireEvent.click(within(list).getByRole('button', { name: /Q3 report\.pdf/ }));
    await waitFor(() => expect(relinked).toEqual([{ name: 'q3-ab12', path: 'Archive/Q3 report.pdf' }]));
    await waitFor(() => expect(toasts.value.map((item) => item.message)).toContain('Now points to Q3 report.pdf.'));
    await waitFor(() => expect(refs?.calls.some((call) => call.url === '/api/refs/resolve')).toBe(true));
  });

  it('tries the name without its extension, then says when nothing is found', async () => {
    const { server } = startTestEngine();
    const looked: string[] = [];
    server.route('GET', '/api/next/files/find', ({ url }) => {
      looked.push(url.searchParams.get('q') ?? '');
      return { files: [] };
    });
    render(<FindByName token={token} item={gone} />);
    fireEvent.click(screen.getByRole('button', { name: /Find by name/ }));
    expect(await screen.findByText('No file of yours is called “Q3 report.pdf”.')).toBeTruthy();
    expect(looked).toEqual(['Q3 report.pdf', 'Q3 report']);
  });

  it('is only for the reference’s owner', () => {
    startTestEngine();
    sharedCopy({}, 'ben');
    const { container } = render(<FindByName token={token} item={gone} />);
    expect(container.textContent).toBe('');
  });
});
