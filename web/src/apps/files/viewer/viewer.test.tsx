// The file page against a fake server: pictures zoom, fit and turn, and step
// to the folder's other pictures; text finds and copies; a log follows new
// lines over /stream and picks up after a dropped connection without repeating
// any; video plays from the download link; what can't be shown offers itself
// as text.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { setLocation } from '@actions';
import { stopEngine } from '@engine';
import { fakeSockets, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import { resetFavoritesForTests } from '../data/favorites';
import { resetFoldersForTests } from '../data/folders';
import { resetOpsForTests } from '../data/ops';
import { resetTagsForTests } from '../data/tags';
import FilesScreen from '../FilesScreen';

const STAMP = 1_765_000_000;

function row(name: string, more: Record<string, unknown> = {}) {
  return { name, is_dir: false, size_bytes: 10, size_str: '10 B', modified_timestamp: STAMP, tags: [], is_shared: false, ...more };
}

/** A raw file read: the route throws a Response so the fake sends these bytes as they are. */
function raw(body: BodyInit): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with something other than JSON
  throw new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
}

function serve(files: readonly unknown[]) {
  const { server } = startTestEngine();
  server.route('GET', '/api/favorites', () => ({ favorites: [] }));
  server.route('GET', '/api/files/', () => ({ files, tag_colors: {}, can_tag: true }));
  return server;
}

function Page({ path, query = {} }: { path: string; query?: Record<string, string> }) {
  return (
    <>
      <FilesScreen params={{ path }} query={query} />
      <DialogHost />
      <Toaster />
    </>
  );
}

let replace: Mock<(url: string | URL) => void>;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(20);
  replace = vi.fn<(url: string | URL) => void>();
  vi.spyOn(globalThis.location, 'assign').mockImplementation(() => undefined);
  vi.spyOn(globalThis.location, 'replace').mockImplementation(replace);
  setLocation('files', '/files/');
});

afterEach(() => {
  vi.restoreAllMocks();
  stopEngine();
  resetFoldersForTests();
  resetFavoritesForTests();
  resetOpsForTests();
  resetTagsForTests();
  toasts.value = [];
});

describe('pictures', () => {
  it('zooms, fits and turns a picture', async () => {
    serve([row('a.jpg'), row('b.jpg')]);
    render(<Page path="b.jpg" />);
    const picture = await screen.findByRole('img', { name: 'b.jpg' });
    expect(picture.getAttribute('src')).toBe('/files/b.jpg?mode=raw');
    const tools = screen.getByRole('toolbar', { name: 'Picture tools' });
    const zoom = () => tools.querySelector('.files-media-zoom')?.textContent;
    expect(zoom()).toBe('100%');
    fireEvent.click(within(tools).getByRole('button', { name: 'Zoom in' }));
    expect(zoom()).toBe('150%');
    fireEvent.click(within(tools).getByRole('button', { name: 'Zoom out' }));
    fireEvent.click(within(tools).getByRole('button', { name: 'Zoom out' }));
    expect(zoom()).toBe('75%');
    const stage = picture.closest('.files-media-stage');
    if (!stage) throw new Error('no stage');
    fireEvent.keyDown(stage, { key: '0' });
    expect(zoom()).toBe('100%');
    fireEvent.click(within(tools).getByRole('button', { name: 'Rotate' }));
    expect(picture.style.transform).toBe('rotate(90deg)');
  });

  it("steps to the folder's other pictures and videos, with the buttons and the arrow keys", async () => {
    serve([row('a.jpg'), row('b.jpg'), row('c.txt'), row('d.mp4')]);
    render(<Page path="b.jpg" />);
    await screen.findByRole('img', { name: 'b.jpg' });
    fireEvent.click(await screen.findByRole('button', { name: 'Next: d.mp4' }));
    expect(String(replace.mock.calls.at(-1)?.[0])).toMatch(/\/files\/d\.mp4$/);
    // The keys are listened for once the page has painted.
    await waitFor(() => {
      fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
      expect(String(replace.mock.calls.at(-1)?.[0])).toMatch(/\/files\/a\.jpg$/);
    });
  });
});

describe('text', () => {
  async function opened(name: string, text: string): Promise<HTMLElement> {
    const body = await screen.findByRole('document', { name: `Contents of ${name}` });
    await waitFor(() => expect(body.textContent).toContain(text));
    return body;
  }

  it('finds in a text file, marks the matches and steps through them', async () => {
    const server = serve([row('fruit.txt')]);
    server.route('GET', '/files/fruit.txt', () => raw('one apple\ntwo apples\nno pears\n'));
    render(<Page path="fruit.txt" />);
    const body = await opened('fruit.txt', 'pears');
    fireEvent.input(screen.getByRole('searchbox', { name: 'Find in file' }), { target: { value: 'APPLE' } });
    expect(await screen.findByText('1 of 2')).toBeTruthy();
    expect([...body.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['apple', 'apple']);
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Find in file' }), { key: 'Enter' });
    expect(await screen.findByText('2 of 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Previous match' }));
    expect(await screen.findByText('1 of 2')).toBeTruthy();
    fireEvent.input(screen.getByRole('searchbox', { name: 'Find in file' }), { target: { value: 'plum' } });
    expect(await screen.findByText('No matches')).toBeTruthy();
  });

  it('copies all the text, and checks the line asked for', async () => {
    const server = serve([row('fruit.txt')]);
    server.route('GET', '/files/fruit.txt', () => raw('one\ntwo\nthree\n'));
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<Page path="fruit.txt" />);
    await opened('fruit.txt', 'three');
    const tools = screen.getByRole('toolbar', { name: 'Text tools' });
    fireEvent.click(within(tools).getByRole('button', { name: 'Copy all' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('one\ntwo\nthree'));
    expect(await screen.findByText('Copied 3 lines')).toBeTruthy();

    fireEvent.click(within(tools).getByRole('button', { name: 'Go to line' }));
    const ask = await screen.findByRole('dialog', { name: 'Go to line' });
    fireEvent.input(within(ask).getByRole('textbox', { name: 'Line number (1 to 3)' }), { target: { value: '9' } });
    fireEvent.click(within(ask).getByRole('button', { name: 'Go' }));
    expect(await within(ask).findByText('Type a number from 1 to 3')).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
  });

  it('follows new lines live, and picks up after a dropped connection without repeating any', async () => {
    const sockets = fakeSockets();
    try {
      const server = serve([row('app 100%.log')]);
      server.route('GET', '/files/app%20100%25.log', () => raw('one\ntwo\nthree\n'));
      render(<Page path="app 100%.log" query={{ stream: '' }} />);
      const log = await screen.findByRole('log', { name: 'New lines in app 100%.log' });
      const lines = () => [...log.querySelectorAll('.files-line-text')].map((line) => line.textContent);
      await waitFor(() => expect(sockets.opened).toHaveLength(1));
      const first = sockets.last();
      // The stream route decodes the path twice, so each part is encoded twice.
      expect(first.path).toBe('/stream/app%2520100%2525.log?n=1000');
      first.accept();
      first.push({ type: 'line', data: 'one' });
      first.push({ type: 'line', data: 'two' });
      await waitFor(() => expect(lines()).toEqual(['one', 'two']));
      expect(screen.getAllByRole('status').some((status) => status.textContent === 'Live')).toBe(true);

      first.drop(1006);
      await waitFor(() => expect(sockets.opened).toHaveLength(2), { timeout: 3000 });
      const second = sockets.last();
      // It asks for as many lines as it has, and keeps only what comes after them.
      expect(second.path).toBe('/stream/app%2520100%2525.log?n=2');
      second.accept();
      for (const data of ['one', 'two', 'three']) second.push({ type: 'line', data });
      await waitFor(() => expect(lines()).toEqual(['one', 'two', 'three']));

      fireEvent.click(screen.getByRole('button', { name: 'Stop following' }));
      expect(await screen.findByRole('document', { name: 'Contents of app 100%.log' })).toBeTruthy();
      expect(second.closedWith).not.toBeNull();
    } finally {
      sockets.restore();
    }
  });
});

describe('other files', () => {
  it('plays a video from the download link, which serves byte ranges', async () => {
    serve([row('clip.mp4')]);
    const { container } = render(<Page path="clip.mp4" />);
    await waitFor(() => expect(container.querySelector('video')?.getAttribute('src')).toBe('/files/clip.mp4?download=1'));
  });

  it("says what it can't show, and opens it as text when asked", async () => {
    const server = serve([row('data.bin')]);
    server.route('GET', '/files/data.bin', () => raw('plain enough\n'));
    render(<Page path="data.bin" />);
    expect(await screen.findByText('No preview for this kind of file')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open as text' }));
    const body = await screen.findByRole('document', { name: 'Contents of data.bin' });
    await waitFor(() => expect(body.textContent).toContain('plain enough'));
  });
});
