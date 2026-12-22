// Automatic tags (✦) in Files against a fake server: the listing's
// `auto_tags` show as outlined chips after the person's own tags, saying why
// on hover; a click shows them with Remove (DELETE /api/next/tags/<id>/items)
// and, once taken off by hand, "Put the automatic tag back" (POST); none show
// when the listing has none or the person hid them.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocation } from '@actions';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import { autoTitle, autoWhy, shownAutoTags } from './data/autotags';
import { resetFavoritesForTests } from './data/favorites';
import { resetFoldersForTests } from './data/folders';
import { resetOpsForTests } from './data/ops';
import { resetTagsForTests } from './data/tags';
import { toAutoTags, toEntry, toFolder } from './data/types';
import FilesScreen from './FilesScreen';

vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), useMe: () => null }));

const STAMP = 1_765_000_000;

function row(name: string, more: Record<string, unknown> = {}) {
  return { name, is_dir: false, size_bytes: 10, size_str: '10 B', modified_timestamp: STAMP, tags: [], is_shared: false, ...more };
}

const FAMILY = { kind: 'chat.conversation', id: 'c1', title: 'Family' };

function Page() {
  return (
    <>
      <FilesScreen params={{ path: '' }} query={{}} />
      <DialogHost />
      <Toaster />
    </>
  );
}

interface Server {
  removed: string[];
  on: string[];
  calls: string[];
}

function serve(files: readonly unknown[], extra: Record<string, unknown> = {}): Server {
  const state: Server = { removed: [], on: ['chat-attachment', 'photo'], calls: [] };
  const { server } = startTestEngine();
  server.route('GET', '/api/favorites', () => ({ favorites: [] }));
  server.route('GET', '/api/files/', () => ({ files, tag_colors: {}, can_tag: true, auto_tag_ids: { 'chat-attachment': 7 }, ...extra }));
  server.route('GET', '/api/next/tags/auto/item', ({ url }) => {
    state.calls.push(`item ${url.searchParams.get('kind')} ${url.searchParams.get('key')}`);
    return { tags: state.on, removed: state.removed, hidden: false };
  });
  server.route('GET', '/api/next/tags/auto', () => ({ rules: [{ key: 'chat-attachment', tagId: 7 }, { key: 'photo', tagId: 9 }, { key: 'video', tagId: null }], hidden: false }));
  server.route('DELETE', '/api/next/tags/9/items', ({ url }) => {
    state.calls.push(`del 9 ${url.searchParams.get('kind')} ${url.searchParams.get('key')}`);
    state.on = state.on.filter((key) => key !== 'photo');
    state.removed = ['photo'];
    return { ok: true };
  });
  server.route('POST', '/api/next/tags/9/items', ({ body }) => {
    state.calls.push(`post 9 ${JSON.stringify(body)}`);
    state.on = [...state.on, 'photo'];
    state.removed = [];
    return { ok: true };
  });
  return state;
}

async function rowOf(name: string): Promise<HTMLElement> {
  const list = await screen.findByRole('listbox', { name: 'Contents of Files' });
  await waitFor(() => expect(list.textContent).toContain(name));
  const found = within(list)
    .queryAllByRole('option')
    .find((option) => option.querySelector('.files-name')?.textContent === name);
  if (!found) throw new Error(`no row for ${name}`);
  return found;
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(48);
  vi.spyOn(globalThis.location, 'assign').mockImplementation(() => undefined);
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

describe('reading automatic tags', () => {
  it('reads the listing defensively', () => {
    expect(toAutoTags([{ key: 'photo' }, { key: 'Bad Key' }, { key: 'chat-attachment', origin: FAMILY, at: 5 }, 'x', { key: 'video', origin: { title: 'no kind' } }])).toEqual([
      { key: 'photo', origin: null, at: null },
      { key: 'chat-attachment', origin: FAMILY, at: 5 },
      { key: 'video', origin: null, at: null },
    ]);
    expect(toEntry('', row('a.txt'))?.autoTags).toBeUndefined();
    expect(toEntry('Work', row('a.txt', { auto_tags: [{ key: 'document' }] }))?.autoTags).toEqual([{ key: 'document', origin: null, at: null }]);
    expect(toFolder('', { files: [], auto_tag_ids: { photo: 9, bad: 'x' } }).autoTagIds).toEqual({ photo: 9 });
  });

  it('says why each tag is there', () => {
    expect(autoWhy({ key: 'chat-attachment', origin: FAMILY, at: null })).toBe('From chat Family');
    expect(autoWhy({ key: 'booking', origin: { kind: 'booking.booking', title: 'Intro call' }, at: null })).toBe('From the booking Intro call');
    expect(autoWhy({ key: 'screenshot', origin: null, at: null })).toBe('Pictures of a screen.');
    expect(autoTitle({ key: 'photo', origin: null, at: null })).toBe('Automatic tag · Pictures taken with a camera (they carry camera details).');
    const entry = toEntry('', row('a.jpg', { auto_tags: [{ key: 'screenshot' }, { key: 'chat-attachment' }] }));
    expect(entry && shownAutoTags(entry).map((tag) => tag.key)).toEqual(['chat-attachment', 'screenshot']);
  });
});

describe('automatic tags in a folder', () => {
  it('shows them as outlined chips after your own tags, with why on hover', async () => {
    serve([row('beach.jpg', { auto_tags: [{ key: 'chat-attachment', origin: FAMILY, at: 1 }] }), row('plain.txt', { auto_tags: [] })]);
    render(<Page />);
    const beach = await rowOf('beach.jpg');
    const chip = beach.querySelector('.files-tag-auto .kit-chip');
    expect(chip?.classList.contains('tags-chip-auto')).toBe(true);
    expect(chip?.textContent).toBe('Chat attachment');
    expect(chip?.getAttribute('title')).toBe('Automatic tag · From chat Family');
    // Screen readers hear the tags in the row's name (the chips themselves are pointer shortcuts).
    expect(beach.querySelector('.files-tags .sr-only')?.textContent).toContain('✦ Chat attachment');
    expect((await rowOf('plain.txt')).querySelector('.files-tag-auto')).toBeNull();
  });

  it('takes one off by hand and puts it back', async () => {
    const state = serve([row('beach.jpg', { auto_tags: [{ key: 'chat-attachment', origin: FAMILY }, { key: 'photo' }] })]);
    render(<Page />);
    const beach = await rowOf('beach.jpg');
    const chip = beach.querySelector('.files-tag-auto');
    if (!chip) throw new Error('no automatic chip');
    fireEvent.click(chip);
    const dialog = await screen.findByRole('dialog', { name: 'Automatic tags on beach.jpg' });
    await within(dialog).findByText('From chat Family');
    expect(state.calls).toContain('item file beach.jpg');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove the automatic tag Photo' }));
    await waitFor(() => expect(state.calls).toContain('del 9 file beach.jpg'));
    await waitFor(() => expect(toasts.value.map((item) => item.message)).toContain('Removed it from beach.jpg. It stays off.'));
    const putBack = await within(dialog).findByRole('button', { name: /Put the automatic tag back/ });
    expect(within(dialog).getByText('Taken off by hand')).toBeTruthy();
    fireEvent.click(putBack);
    await waitFor(() => expect(state.calls).toContain('post 9 {"kind":"file","key":"beach.jpg"}'));
    await waitFor(() => expect(within(dialog).queryByText('Taken off by hand')).toBeNull());
  });

  it('draws none when the listing has none (hidden, or nothing put on)', async () => {
    serve([row('a.txt'), row('b.txt')], { auto_hidden: true });
    render(<Page />);
    const a = await rowOf('a.txt');
    expect(a.querySelector('.files-tag-auto')).toBeNull();
  });
});
