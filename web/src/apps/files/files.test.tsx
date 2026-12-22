// The Files screens against a fake server (the old routes: /api/files/<path>,
// /files/<path>?mode=raw, /delete, /edit, /rename, /mkdir, /api/favorites):
// a folder lists, sorts, filters and shows its hidden files; ticked entries get
// the selection bar; menus offer what fits each entry; deletes wait out Undo;
// Share and Chat get the items the way their pages read them; the editor saves
// a file in its own line endings and asks before losing anyone's changes.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import { registerActions, setLocation } from '@actions';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import { readRaw } from '@lib/storage';
import { setSetting } from '@shell';
import actions from './actions';
import { deleteEntries } from './data/api';
import { resetFavoritesForTests } from './data/favorites';
import { invalidate, resetFoldersForTests } from './data/folders';
import { resetOpsForTests } from './data/ops';
import { resetTagsForTests } from './data/tags';
import EditScreen, { fromEditable, toEditable } from './EditScreen';
import FilesScreen from './FilesScreen';
import manifest from './manifest';

// Who is signed in, as /api/me says (null: not loaded, and then every flag counts as on).
const signedIn = vi.hoisted((): { me: unknown } => ({ me: null }));
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), useMe: () => signedIn.me }));

const STAMP = 1_765_000_000;

function row(name: string, more: Record<string, unknown> = {}) {
  return { name, is_dir: false, size_bytes: 10, size_str: '10 B', modified_timestamp: STAMP, tags: [], is_shared: false, ...more };
}

const TOP = [row('Work', { is_dir: true, child_count: 2 }), row('notes.txt'), row('.hidden'), row('Media', { is_dir: true, is_mount: true, writable: false })];

/** A raw file read: the route throws a Response so the fake sends these bytes as they are. */
function raw(body: BodyInit): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with something other than JSON
  throw new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
}

function notFound(): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with an error
  throw new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
}

function serve(top: readonly unknown[] = TOP) {
  const { server } = startTestEngine();
  server.route('GET', '/api/favorites', () => ({ favorites: [] }));
  server.route('GET', '/api/files/', () => ({ files: top, tag_colors: {}, can_tag: true }));
  server.route('GET', '/api/files/Work', () => ({ files: [row('plan.md')], tag_colors: {}, can_tag: true }));
  return server;
}

/** The screen as the shell shows it: with its dialogs and toasts. */
function Page({ path, query = {} }: { path: string; query?: Record<string, string> }) {
  return (
    <>
      <FilesScreen params={{ path }} query={query} />
      <DialogHost />
      <Toaster />
    </>
  );
}

async function listOf(folder: string): Promise<HTMLElement> {
  const list = await screen.findByRole('listbox', { name: `Contents of ${folder}` });
  await waitFor(() => expect(within(list).queryAllByRole('option').length).toBeGreaterThan(0));
  return list;
}

function names(list: HTMLElement): string[] {
  return within(list)
    .queryAllByRole('option')
    .map((option) => option.querySelector('.files-name')?.textContent ?? '');
}

function rowOf(list: HTMLElement, name: string): HTMLElement {
  const found = within(list)
    .queryAllByRole('option')
    .find((option) => option.querySelector('.files-name')?.textContent === name);
  if (!found) throw new Error(`no row for ${name}: ${names(list).join(', ')}`);
  return found;
}

/** Tick a row with its tick box (Space does it from the keyboard). */
function tick(list: HTMLElement, name: string): void {
  const box = rowOf(list, name).querySelector('.kit-row-check');
  if (!box) throw new Error(`no tick box on ${name}`);
  fireEvent.click(box);
}

async function choose(list: HTMLElement, name: string, item: RegExp): Promise<void> {
  fireEvent.contextMenu(rowOf(list, name), { clientX: 20, clientY: 20 });
  const menu = await screen.findByRole('menu');
  fireEvent.click(within(menu).getByRole('menuitem', { name: item }));
}

let assign: Mock<(url: string | URL) => void>;

// happy-dom has no layout: give the lists' scrollers and rows real sizes.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(48);
  // Pages outside the app (no router in a test) load with location.assign.
  assign = vi.fn<(url: string | URL) => void>();
  vi.spyOn(globalThis.location, 'assign').mockImplementation(assign);
  vi.spyOn(globalThis.location, 'replace').mockImplementation(() => undefined);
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
  signedIn.me = null;
  for (const key of ['files.view', 'files.sort', 'files.hidden']) void setSetting(key, undefined);
});

describe('files section', () => {
  it('declares the old URLs for browsing and editing, and Encrypted storage', () => {
    expect(manifest.routes.map((route) => route.path)).toEqual(['/files/:path*', '/files/.aird-vault/:rest*', '/edit/:path*']);
  });

  it('lists a folder, folders first, hiding dot files behind a count', async () => {
    serve();
    render(<FilesScreen params={{ path: '' }} query={{}} />);
    const list = await screen.findByRole('listbox', { name: 'Contents of Files' });
    await waitFor(() => expect(list.textContent).toContain('notes.txt'));
    const text = list.textContent;
    expect(text.indexOf('Work')).toBeLessThan(text.indexOf('notes.txt'));
    expect(text).not.toContain('.hidden');
    expect(screen.getByRole('button', { name: 'Show 1 hidden item' })).toBeTruthy();
  });

  it('opens a text file on its own page, with its lines', async () => {
    const server = serve();
    server.route('GET', '/files/notes.txt', () => raw('first line\nsecond line\n'));
    render(<FilesScreen params={{ path: 'notes.txt' }} query={{}} />);
    expect(await screen.findByRole('heading', { name: 'notes.txt' })).toBeTruthy();
    const body = await screen.findByRole('document', { name: 'Contents of notes.txt' });
    await waitFor(() => expect(body.textContent).toContain('second line'));
    expect(screen.getByText('2 lines · 10 B')).toBeTruthy();
  });

  it('says so when a folder is not there', async () => {
    serve();
    render(<FilesScreen params={{ path: 'Gone' }} query={{}} />);
    expect(await screen.findByText("This folder isn't here")).toBeTruthy();
  });

  it('opens a file its folder lists without reading the file as a folder', async () => {
    const server = serve();
    const asked: string[] = [];
    server.route('GET', '/api/files/notes.txt', () => {
      asked.push('notes.txt');
      notFound();
    });
    server.route('GET', '/files/notes.txt', () => raw('first line\n'));
    const view = render(<FilesScreen params={{ path: '' }} query={{}} />);
    await listOf('Files');
    view.rerender(<FilesScreen params={{ path: 'notes.txt' }} query={{}} />);
    const body = await screen.findByRole('document', { name: 'Contents of notes.txt' });
    await waitFor(() => expect(body.textContent).toContain('first line'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(asked).toEqual([]);

    // Gone from its folder while open (moved, or deleted elsewhere): the screen says so, not a spinner.
    server.route('GET', '/api/files/', () => ({ files: TOP.filter((item) => item.name !== 'notes.txt'), tag_colors: {}, can_tag: true }));
    invalidate(['']);
    expect(await screen.findByText("This folder isn't here")).toBeTruthy();
  });

  it('reads both a linked file and its folder at once', async () => {
    const server = serve();
    const asked: string[] = [];
    let answer: () => void = () => undefined;
    const folderReady = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.route('GET', '/api/files/Work', async () => {
      asked.push('Work');
      await folderReady;
      return { files: [row('plan.md')], tag_colors: {}, can_tag: true };
    });
    server.route('GET', '/api/files/Work/plan.md', () => {
      asked.push('Work/plan.md');
      notFound();
    });
    server.route('GET', '/files/Work/plan.md', () => raw('# Plan\n'));
    render(<FilesScreen params={{ path: 'Work/plan.md' }} query={{}} />);
    // The folder hasn't answered yet, and the path's own read is already out.
    await waitFor(() => expect(asked).toContain('Work/plan.md'));
    expect(asked).toContain('Work');
    answer();
    expect(await screen.findByRole('heading', { name: 'plan.md' })).toBeTruthy();
  });
});

describe('browsing', () => {
  let unregister: () => void = () => undefined;
  beforeEach(() => {
    unregister = registerActions(actions);
  });
  afterEach(() => unregister());

  it('ticks entries and offers what can be done to them; selects all and clears', async () => {
    serve();
    render(<Page path="" />);
    const list = await listOf('Files');
    tick(list, 'notes.txt');
    const bar = await screen.findByRole('toolbar', { name: 'Selected items' });
    expect(bar.textContent).toContain('1 selected');
    for (const label of ['Download', 'Move to…', 'Delete']) expect(within(bar).getByRole('button', { name: label })).toBeTruthy();
    fireEvent.click(within(bar).getByRole('button', { name: 'Select all 3' }));
    await waitFor(() => expect(bar.textContent).toContain('3 selected'));
    // The mount folder is part of it now, and a mount can't be deleted.
    expect(within(bar).queryByRole('button', { name: 'Delete' })).toBeNull();
    fireEvent.click(within(bar).getByRole('button', { name: 'Clear selection' }));
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Selected items' })).toBeNull());
  });

  it('sorts by a column heading, biggest first, folders still first, and the other way round on a second click', async () => {
    serve([row('Work', { is_dir: true }), row('b.txt', { size_bytes: 300 }), row('a.txt', { size_bytes: 20 }), row('c.txt', { size_bytes: 100 })]);
    render(<Page path="" />);
    const list = await listOf('Files');
    await waitFor(() => expect(names(list)).toEqual(['Work', 'a.txt', 'b.txt', 'c.txt']));
    const sorting = screen.getByRole('group', { name: 'Sort' });
    expect(within(sorting).getByRole('button', { name: 'Name, sorted ascending' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(sorting).getByRole('button', { name: 'Size' }));
    await waitFor(() => expect(names(list)).toEqual(['Work', 'b.txt', 'c.txt', 'a.txt']));
    expect(within(sorting).getByRole('button', { name: 'Size, sorted descending' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(sorting).getByRole('button', { name: 'Name' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(within(sorting).getByRole('button', { name: 'Size, sorted descending' }));
    await waitFor(() => expect(names(list)).toEqual(['Work', 'a.txt', 'c.txt', 'b.txt']));
    expect(within(sorting).getByRole('button', { name: 'Size, sorted ascending' })).toBeTruthy();
  });

  it('filters by name as you type, and by type from the old page links', async () => {
    serve([row('Work', { is_dir: true }), row('notes.txt'), row('photo.jpg'), row('song.mp3')]);
    const first = render(<Page path="" />);
    const list = await listOf('Files');
    fireEvent.input(screen.getByRole('searchbox', { name: 'Filter by name' }), { target: { value: 'NOTE' } });
    await waitFor(() => expect(names(list)).toEqual(['notes.txt']));
    expect(screen.getByText('1 of 4 shown')).toBeTruthy();
    first.unmount();

    render(<Page path="" query={{ type: 'images' }} />);
    const pictures = await listOf('Files');
    await waitFor(() => expect(names(pictures)).toEqual(['Work', 'photo.jpg']));
  });

  it("shows each entry's own tags and those from folders above, from the person's tag list, and filters by one", async () => {
    const server = serve();
    server.route('GET', '/api/user-tags', () => ({
      tags: [
        { id: 1, name: 'plan', color: '#f59e0b', files: ['notes.txt'] },
        { id: 2, name: 'team', color: '#3b82f6', files: ['Work'] },
      ],
    }));
    const top = render(<Page path="" />);
    const list = await listOf('Files');
    await waitFor(() => expect(rowOf(list, 'notes.txt').textContent).toContain('plan'));
    expect(rowOf(list, 'Work').textContent).toContain('team');
    top.unmount();

    // plan.md is in Work, so it carries "team" too, and the filter finds it.
    render(<Page path="Work" query={{ tag: 'team' }} />);
    const work = await listOf('Work');
    await waitFor(() => expect(names(work)).toEqual(['plan.md']));
    expect(screen.getByText('Tagged team')).toBeTruthy();
  });

  it('shows hidden files when asked', async () => {
    serve();
    render(<Page path="" />);
    const list = await listOf('Files');
    expect(names(list)).not.toContain('.hidden');
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 hidden item' }));
    await waitFor(() => expect(names(list)).toContain('.hidden'));
    expect(screen.queryByRole('button', { name: 'Show 1 hidden item' })).toBeNull();
  });

  it('shows tiles in the grid, with thumbnails for pictures but never for SVG', async () => {
    serve([row('photo.jpg'), row('logo.svg'), row('notes.txt')]);
    render(<Page path="" />);
    await listOf('Files');
    fireEvent.click(screen.getByRole('button', { name: 'Grid' }));
    await waitFor(() => expect(document.querySelector('.files-grid')).not.toBeNull());
    const grid = await listOf('Files');
    const thumb = rowOf(grid, 'photo.jpg').querySelector('img')?.getAttribute('src') ?? '';
    expect(thumb).toMatch(new RegExp(`^/api/file-thumbs\\?path=photo\\.jpg&size=\\d+&v=${STAMP}$`));
    expect(rowOf(grid, 'logo.svg').querySelector('img')).toBeNull();
    expect(rowOf(grid, 'notes.txt').querySelector('img')).toBeNull();
  });

  it('opens a menu on a right click, leaving out what a mount may not do', async () => {
    serve();
    render(<Page path="" />);
    const list = await listOf('Files');
    fireEvent.contextMenu(rowOf(list, 'notes.txt'), { clientX: 20, clientY: 20 });
    const menu = await screen.findByRole('menu');
    for (const item of [/^Open(?! in)/, /^Open in a new tab/, /^Download/, /^Rename…/, /^Details/, /^Delete/]) expect(within(menu).getByRole('menuitem', { name: item })).toBeTruthy();

    fireEvent.contextMenu(rowOf(list, 'Media'), { clientX: 20, clientY: 20 });
    await waitFor(() => expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: /^Delete/ })).toBeNull());
    const mount = screen.getByRole('menu');
    expect(within(mount).getByRole('menuitem', { name: /^Open(?! in)/ })).toBeTruthy();
    expect(within(mount).queryByRole('menuitem', { name: /^Rename…/ })).toBeNull();
    expect(within(mount).queryByRole('menuitem', { name: /^Move to…/ })).toBeNull();
  });

  it('stars from the menu, and lists starred items from every folder', async () => {
    const server = serve();
    const toggled: unknown[] = [];
    server.route('POST', '/api/favorites/toggle', ({ body }) => {
      toggled.push(body);
      return { favorited: true };
    });
    const first = render(<Page path="" />);
    const list = await listOf('Files');
    await choose(list, 'notes.txt', /^Star/);
    await waitFor(() => expect(toggled).toEqual([{ path: 'notes.txt' }]));
    await waitFor(() => expect(rowOf(list, 'notes.txt').textContent).toContain('Starred'));
    first.unmount();

    server.route('GET', '/api/favorites', () => ({ favorites: ['Work/plan.md', 'notes.txt'] }));
    render(<Page path="" query={{ starred: '' }} />);
    const starred = await listOf('Starred');
    await waitFor(() => expect(new Set(names(starred))).toEqual(new Set(['notes.txt', 'plan.md'])));
  });

  it('deletes at once on screen with Undo, and sends nothing when undone', async () => {
    const server = serve();
    const sent: string[] = [];
    server.route('POST', '/delete', ({ body }) => {
      sent.push((body as URLSearchParams).get('path') ?? '');
      return { ok: true };
    });
    render(<Page path="" />);
    const list = await listOf('Files');
    tick(list, 'notes.txt');
    const bar = await screen.findByRole('toolbar', { name: 'Selected items' });
    fireEvent.click(within(bar).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(names(list)).not.toContain('notes.txt'));
    // What is gone is no longer ticked.
    expect(screen.queryByRole('toolbar', { name: 'Selected items' })).toBeNull();
    expect(await screen.findByText('Deleted notes.txt')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(names(list)).toContain('notes.txt'));
    expect(sent).toEqual([]);
  });

  it('renames and makes folders through their dialogs', async () => {
    const server = serve();
    const posts: string[] = [];
    server.route('POST', '/rename', ({ body }) => {
      const form = body as URLSearchParams;
      posts.push(`rename ${form.get('path') ?? ''} to ${form.get('new_name') ?? ''}`);
      return { ok: true };
    });
    server.route('POST', '/mkdir', ({ body }) => {
      const form = body as URLSearchParams;
      posts.push(`mkdir ${form.get('name') ?? ''} in "${form.get('parent') ?? ''}"`);
      return { ok: true, path: 'Drafts' };
    });
    render(<Page path="" />);
    const list = await listOf('Files');
    await choose(list, 'notes.txt', /^Rename…/);
    const rename = await screen.findByRole('dialog', { name: 'Rename file' });
    fireEvent.input(within(rename).getByRole('textbox', { name: 'New name' }), { target: { value: 'todo.txt' } });
    fireEvent.click(within(rename).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(posts).toEqual(['rename notes.txt to todo.txt']));

    fireEvent.click(screen.getByRole('button', { name: 'New folder…' }));
    const made = await screen.findByRole('dialog', { name: 'New folder' });
    fireEvent.input(within(made).getByRole('textbox', { name: 'Folder name' }), { target: { value: 'Drafts' } });
    fireEvent.click(within(made).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(posts).toContain('mkdir Drafts in ""'));
    expect(await screen.findByText('Made Drafts')).toBeTruthy();
  });

  it("shows details, counting what a folder holds, and links a shared item to Share's page", async () => {
    const server = serve([row('Work', { is_dir: true }), row('notes.txt', { is_shared: true })]);
    server.route('GET', '/api/folder-size', ({ url }) => (url.searchParams.get('path') === 'Work' ? { bytes: 4096, files: 3 } : notFound()));
    render(<Page path="" />);
    const list = await listOf('Files');
    await choose(list, 'Work', /^Details/);
    const folder = await screen.findByRole('dialog', { name: 'Work' });
    await waitFor(() => expect(folder.textContent).toContain('in 3 files'));
    expect(folder.textContent).toContain('Folder');
    fireEvent.click(within(folder).getByRole('button', { name: 'Done' }));

    await choose(list, 'notes.txt', /^Details/);
    const file = await screen.findByRole('dialog', { name: 'notes.txt' });
    expect(file.textContent).toContain('Yes, in a share link');
    expect(within(file).getByRole('link', { name: 'See its shares' }).getAttribute('href')).toBe('/share?path=notes.txt');
  });

  it("offers sharing once the Share section's actions are here, hands them the selected paths, and reads the marks again", async () => {
    const server = serve();
    render(<Page path="" />);
    const list = await listOf('Files');
    tick(list, 'notes.txt');
    const bar = await screen.findByRole('toolbar', { name: 'Selected items' });
    // Share's code isn't here: nothing would happen, so nothing is offered.
    expect(within(bar).queryByRole('button', { name: 'Share…' })).toBeNull();

    const ran: { id: string; refs: string[] }[] = [];
    const record = (id: string) => (ctx: ActionContext) => {
      ran.push({ id, refs: ctx.selection.map((ref) => `${ref.kind} ${ref.id} ${ref.title} ${ref.url ?? ''}`) });
      return Promise.resolve();
    };
    const stopShare = registerActions([
      { id: 'share.create', label: 'files.action.share', when: (ctx) => ctx.selection.length > 0, run: record('share.create') },
      { id: 'share.add', label: 'files.action.shareAdd', bulk: true, when: (ctx) => ctx.selection.length > 0, run: record('share.add') },
      { id: 'share.details', label: 'files.action.shareDetails', when: (ctx) => ctx.selection.length === 1, run: record('share.details') },
    ]);
    try {
      // The link is made while the dialog is open; the listing then says so.
      server.route('GET', '/api/files/', () => ({ files: [row('Work', { is_dir: true }), row('notes.txt', { is_shared: true })], tag_colors: {}, can_tag: true }));
      fireEvent.click(await within(bar).findByRole('button', { name: 'Share…' }));
      await waitFor(() => expect(ran).toEqual([{ id: 'share.create', refs: ['files.path notes.txt notes.txt /files/notes.txt'] }]));
      await waitFor(() => expect(rowOf(list, 'notes.txt').textContent).toContain('Shared'));

      await choose(list, 'Work', /^Add to a share/);
      await waitFor(() => expect(ran[1]).toEqual({ id: 'share.add', refs: ['files.path Work Work /files/Work/'] }));
      // "Show links…" only for a shared item.
      await choose(list, 'notes.txt', /^Show links/);
      await waitFor(() => expect(ran[2]).toEqual({ id: 'share.details', refs: ['files.path notes.txt notes.txt /files/notes.txt'] }));
      fireEvent.contextMenu(rowOf(list, 'Work'));
      await screen.findByRole('menuitem', { name: /^Details/ });
      expect(screen.queryByRole('menuitem', { name: /^Show links/ })).toBeNull();
      expect(assign).not.toHaveBeenCalled();
    } finally {
      stopShare();
    }
  });

  it('tags a file, and keeps the Tags dialog open on Escape while it saves', async () => {
    const server = serve();
    server.route('GET', '/api/user-tags', () => ({ tags: [{ id: 1, name: 'plan', color: '#f59e0b', files: [] }] }));
    const linked: { reply?: (body: unknown) => void; body?: unknown } = {};
    server.route('POST', '/api/user-tags/1/links', ({ body }) => {
      linked.body = body;
      return new Promise((resolve) => (linked.reply = resolve));
    });
    render(<Page path="" />);
    const list = await listOf('Files');
    await choose(list, 'notes.txt', /^Tags/);
    const dialog = await screen.findByRole('dialog', { name: 'Tags for notes.txt' });
    const field = within(dialog).queryByRole('combobox', { name: 'Tags' }) ?? within(dialog).getByRole('textbox', { name: 'Tags' });
    fireEvent.input(field, { target: { value: 'plan' } });
    // The tag there already (its name alone; a new one would say "New tag" too).
    fireEvent.click(await screen.findByRole('option', { name: 'plan' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(linked.body).toEqual({ kind: 'file', resource_key: 'notes.txt' }));

    // Saving: Escape and Cancel wait. (A dialog asked to close would be shut
    // by now: its closing animation doesn't run here.)
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((dialog as HTMLDialogElement).open).toBe(true);
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);

    server.route('GET', '/api/user-tags', () => ({ tags: [{ id: 1, name: 'plan', color: '#f59e0b', files: ['notes.txt'] }] }));
    linked.reply?.({ ok: true });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Tags for notes.txt' })).toBeNull());
    await waitFor(() => expect(rowOf(list, 'notes.txt').textContent).toContain('plan'));
  });

  it('sends items to a chat the way Chat picks them up', async () => {
    signedIn.me = { flags: {}, plugins: { direct_messages: true } };
    serve();
    render(<Page path="" />);
    const list = await listOf('Files');
    await choose(list, 'Work', /^Send in chat/);
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0]?.[0])).toMatch(/\/chat\?attachBatch=1$/);
    expect(JSON.parse(readRaw('aird.chat.pendingAttachBatch', 'session') ?? '[]')).toEqual([{ path: 'Work', isDir: true }]);
  });

  it("copies the folder's path from the crumbs", async () => {
    serve();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<Page path="Work" />);
    await listOf('Work');
    fireEvent.click(screen.getByRole('button', { name: "Copy the folder's path" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/Work'));
    expect(await screen.findByText('Copied /Work')).toBeTruthy();
  });
});

describe('deleting', () => {
  it('sends one guarded /delete per item, folders with their contents, never the top folder', async () => {
    const server = serve();
    const sent: string[] = [];
    server.route('POST', '/delete', ({ body }) => {
      const form = body as URLSearchParams;
      sent.push(`${form.get('path') ?? ''}|${form.get('recursive') ?? ''}`);
      if (form.get('path') === 'gone.txt') notFound();
      return { ok: true };
    });
    const results = await deleteEntries(['', 'Work', 'notes.txt', 'gone.txt', '/']);
    expect(new Set(sent)).toEqual(new Set(['Work|1', 'notes.txt|1', 'gone.txt|1']));
    expect(sent).toHaveLength(3);
    const byPath = Object.fromEntries(results.map((result) => [result.path, result.ok]));
    expect(byPath).toEqual({ '': false, Work: true, 'notes.txt': true, 'gone.txt': true, '/': false });
  });
});

describe('editing', () => {
  const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer;

  function Editor({ path }: { path: string }) {
    return (
      <>
        <EditScreen params={{ path }} query={{}} />
        <DialogHost />
        <Toaster />
      </>
    );
  }

  async function opened(name: string, text: string): Promise<HTMLTextAreaElement> {
    const area = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: `Contents of ${name}` });
    await waitFor(() => expect(area.value).toBe(text));
    return area;
  }

  it('keeps line endings and the byte order mark, and refuses what is not UTF-8', () => {
    const windows = toEditable(bytes('﻿a\r\nb\r\n'));
    expect(windows).toEqual({ text: 'a\nb\n', crlf: true, bom: true });
    expect(fromEditable('a\nb\nc', windows!)).toBe('﻿a\r\nb\r\nc');
    const unix = toEditable(bytes('a\nb'));
    expect(unix).toEqual({ text: 'a\nb', crlf: false, bom: false });
    expect(fromEditable('x\ny', unix!)).toBe('x\ny');
    expect(toEditable(new Uint8Array([0x63, 0x61, 0x66, 0xe9]).buffer)).toBeNull();
  });

  it('saves with Ctrl+S, in the file’s own line endings', async () => {
    const server = serve();
    server.route('GET', '/files/notes.txt', () => raw('one\r\ntwo\r\n'));
    const saved: unknown[] = [];
    server.route('POST', '/edit', ({ body }) => {
      saved.push(body);
      return { ok: true };
    });
    render(<Editor path="notes.txt" />);
    const area = await opened('notes.txt', 'one\ntwo\n');
    fireEvent.input(area, { target: { value: 'one\ntwo\nthree\n' } });
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    fireEvent.keyDown(area, { key: 's', ctrlKey: true });
    await waitFor(() => expect(saved).toEqual([{ path: 'notes.txt', content: 'one\r\ntwo\r\nthree\r\n' }]));
    expect(await screen.findByText('All changes saved')).toBeTruthy();
  });

  it('asks before saving over a copy someone changed after it was opened', async () => {
    const server = serve();
    let stamp = STAMP;
    server.route('GET', '/api/files/', () => ({ files: [row('notes.txt', { modified_timestamp: stamp })], tag_colors: {}, can_tag: true }));
    server.route('GET', '/files/notes.txt', () => raw('one\n'));
    const saved: unknown[] = [];
    server.route('POST', '/edit', ({ body }) => {
      saved.push(body);
      return { ok: true };
    });
    render(<Editor path="notes.txt" />);
    const area = await opened('notes.txt', 'one\n');
    stamp = STAMP + 60;
    fireEvent.input(area, { target: { value: 'mine\n' } });
    fireEvent.keyDown(area, { key: 's', ctrlKey: true });
    const ask = await screen.findByRole('dialog', { name: 'Changed since you opened it' });
    expect(saved).toEqual([]);
    fireEvent.click(within(ask).getByRole('button', { name: 'Save mine anyway' }));
    await waitFor(() => expect(saved).toEqual([{ path: 'notes.txt', content: 'mine\n' }]));
  });

  it('asks before closing with unsaved changes', async () => {
    const server = serve();
    server.route('GET', '/files/notes.txt', () => raw('one\n'));
    render(<Editor path="notes.txt" />);
    const area = await opened('notes.txt', 'one\n');
    fireEvent.input(area, { target: { value: 'changed\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close the editor' }));
    const ask = await screen.findByRole('dialog', { name: 'Discard your changes?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Discard your changes?' })).toBeNull());
    expect(assign).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Close the editor' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard your changes?' })).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0]?.[0])).toMatch(/\/files\/notes\.txt$/);
  });

  it('opens read-only inside a read-only mount', async () => {
    const server = serve();
    server.route('GET', '/api/files/Media', () => ({ files: [row('list.txt')], tag_colors: {}, can_tag: false }));
    server.route('GET', '/files/Media/list.txt', () => raw('x'));
    render(<EditScreen params={{ path: 'Media/list.txt' }} query={{}} />);
    const area = await screen.findByRole('textbox', { name: 'Contents of list.txt' });
    await waitFor(() => expect((area as HTMLTextAreaElement).readOnly).toBe(true));
    expect(screen.getByText('Read only')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
