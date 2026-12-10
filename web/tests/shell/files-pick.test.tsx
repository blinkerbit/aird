// Picking in Files from anywhere: folders, files, the remembered folder.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { pickFiles, pickFolder, type PickedFile } from '@shell/files-pick';
import { me } from '@shell/state';
import type { Me } from '@contracts/wire.generated';

let server: FakeJmap;

const entry = (name: string, size = 0, dir = false) => ({ name, is_dir: dir, size_bytes: size });

beforeEach(() => {
  server = new FakeJmap();
  startTestEngine({ server });
  server.route('GET', '/api/files/', () => ({ files: [entry('notes.txt', 300), entry('Work', 0, true), entry('Photos', 0, true)] }));
  server.route('GET', '/api/files/Work', () => ({ files: [entry('Q1 notes', 0, true), entry('report.pdf', 2048), entry('big.mov', 900_000_000)] }));
  server.route('GET', '/api/files/Work/Q1%20notes', () => ({ files: [] }));
  render(<DialogHost />);
});

afterEach(() => {
  stopEngine();
});

async function dialogNamed(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { name });
  const dialog = heading.closest('dialog');
  if (!dialog) throw new Error(`no dialog around ${name}`);
  return dialog;
}

describe('pickFolder', () => {
  it('browses down and back up, and answers the folder it was in', async () => {
    let answer: string | null | undefined;
    act(() => {
      void pickFolder({ title: 'Save a.pdf to…', start: '' }).then((value) => (answer = value));
    });
    const dialog = await dialogNamed('Save a.pdf to…');
    // Folders only, in name order; files are not listed.
    await waitFor(() => expect(within(dialog).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Photos', 'Work']));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Work' }));
    await within(dialog).findByRole('button', { name: 'Q1 notes' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Q1 notes' }));
    await within(dialog).findByText('No folders in here. Save here, or go back up.');
    const crumbs = within(dialog).getByRole('navigation', { name: 'Folder' });
    expect(within(crumbs).getByRole('button', { name: 'Q1 notes' }).getAttribute('aria-current')).toBe('location');
    fireEvent.click(within(crumbs).getByRole('button', { name: 'Work' }));
    await within(dialog).findByRole('button', { name: 'Q1 notes' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save here' }));
    await waitFor(() => expect(answer).toBe('Work'));
  });

  it('opens where the last pick was made, and answers null when cancelled', async () => {
    let answer: string | null | undefined;
    act(() => {
      void pickFolder({ title: 'Again' }).then((value) => (answer = value));
    });
    const dialog = await dialogNamed('Again');
    await within(dialog).findByRole('button', { name: 'Q1 notes' }); // in Work, from the last test
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(answer).toBeNull());
  });

  it('starts at the top when the folder it would open is gone', async () => {
    server.route('GET', '/api/files/Gone', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with an error
      throw new Response('Directory not found', { status: 404 });
    });
    act(() => {
      void pickFolder({ title: 'Gone', start: 'Gone' });
    });
    const dialog = await dialogNamed('Gone');
    expect(await within(dialog).findByRole('button', { name: 'Photos' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'My files' }).getAttribute('aria-current')).toBe('location');
  });
});

describe('a new folder in pickFolder', () => {
  afterEach(() => {
    me.value = null;
  });

  it('is made where the person is, then opened', async () => {
    const made: string[] = [];
    server.route('POST', '/mkdir', ({ url }) => {
      made.push(`${url.searchParams.get('parent')}|${url.searchParams.get('name')}`);
      return { ok: true, path: 'Work/Drafts' };
    });
    server.route('GET', '/api/files/Work/Drafts', () => ({ files: [] }));
    let answer: string | null | undefined;
    act(() => {
      void pickFolder({ title: 'Save b.pdf to…', start: 'Work' }).then((value) => (answer = value));
    });
    const dialog = await dialogNamed('Save b.pdf to…');
    await within(dialog).findByRole('button', { name: 'Q1 notes' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'New folder' }));
    fireEvent.input(within(dialog).getByRole('textbox', { name: 'Folder name' }), { target: { value: ' Drafts ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    const crumbs = within(dialog).getByRole('navigation', { name: 'Folder' });
    await waitFor(() => expect(within(crumbs).getByRole('button', { name: 'Drafts' }).getAttribute('aria-current')).toBe('location'));
    expect(made).toEqual(['Work|Drafts']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save here' }));
    await waitFor(() => expect(answer).toBe('Work/Drafts'));
  });

  it('says why one could not be made, and Escape closes only the name', async () => {
    server.route('POST', '/mkdir', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with an error
      throw new Response('A file or folder with that name already exists', { status: 409 });
    });
    act(() => {
      void pickFolder({ title: 'Taken', start: '' });
    });
    const dialog = await dialogNamed('Taken');
    await within(dialog).findByRole('button', { name: 'Photos' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'New folder' }));
    const field = within(dialog).getByRole('textbox', { name: 'Folder name' });
    fireEvent.input(field, { target: { value: 'a/b' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('can\'t contain /');
    fireEvent.input(field, { target: { value: 'Photos' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain("There's already something called Photos here.");
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(within(dialog).getByRole('button', { name: 'New folder' })).toBeTruthy();
    expect((dialog as HTMLDialogElement).open).toBe(true);
  });

  it('is not offered when the caller says so, or when folder creation is off', async () => {
    act(() => {
      void pickFolder({ title: 'No new', start: '', newFolder: false });
    });
    let dialog = await dialogNamed('No new');
    await within(dialog).findByRole('button', { name: 'Photos' });
    expect(within(dialog).queryByRole('button', { name: 'New folder' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'No new' })).toBeNull());

    me.value = { flags: { folder_create: false } } as unknown as Me;
    act(() => {
      void pickFolder({ title: 'Turned off', start: '' });
    });
    dialog = await dialogNamed('Turned off');
    await within(dialog).findByRole('button', { name: 'Photos' });
    expect(within(dialog).queryByRole('button', { name: 'New folder' })).toBeNull();
  });
});

describe('pickFiles', () => {
  it('ticks files across folders, notes big ones, and confirms with the dialog still open', async () => {
    const confirmed: (readonly PickedFile[])[] = [];
    let answer: PickedFile[] | null | undefined;
    act(() => {
      void pickFiles({
        title: 'Attach from Files',
        start: '',
        confirmLabel: (count) => `Attach (${count})`,
        note: (file) => (file.size > 100_000_000 ? 'Goes as a link' : null),
        confirm: async (files) => {
          confirmed.push(files);
          await Promise.resolve();
        },
      }).then((value) => (answer = value));
    });
    const dialog = await dialogNamed('Attach from Files');
    const attach = within(dialog).getByRole('button', { name: 'Attach (0)' });
    expect(attach.hasAttribute('disabled')).toBe(true);
    fireEvent.click(await within(dialog).findByRole('button', { name: /notes\.txt/ }));
    expect(within(dialog).getByRole('button', { name: /notes\.txt/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Work' }));
    const big = await within(dialog).findByRole('button', { name: /big\.mov/ });
    expect(big.textContent).toContain('Goes as a link');
    expect(big.textContent).toContain('858 MB');
    fireEvent.click(within(dialog).getByRole('button', { name: /report\.pdf/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Attach (2)' }));
    await waitFor(() => expect(answer?.map((file) => file.path)).toEqual(['notes.txt', 'Work/report.pdf']));
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.map((file) => [file.name, file.size, file.isDir])).toEqual([
      ['notes.txt', 300, false],
      ['report.pdf', 2048, false],
    ]);
  });

  it('stays open when confirming says so, and picks folders when asked', async () => {
    let answer: PickedFile[] | null | undefined;
    let tries = 0;
    act(() => {
      void pickFiles({
        title: 'Share',
        start: '',
        single: true,
        folders: true,
        confirmLabel: () => 'Share',
        confirm: () => Promise.resolve((tries += 1) > 1),
      }).then((value) => (answer = value));
    });
    const dialog = await dialogNamed('Share');
    const tick = await within(dialog).findByRole('button', { name: 'Pick Work' });
    fireEvent.click(tick);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pick Photos' })); // one only: Photos replaces Work
    expect(tick.getAttribute('aria-pressed')).toBe('false');
    const share = within(dialog).getAllByRole('button', { name: 'Share' }).at(-1)!;
    fireEvent.click(share);
    await waitFor(() => expect(tries).toBe(1));
    expect(answer).toBeUndefined();
    fireEvent.click(share);
    await waitFor(() => expect(answer?.map((file) => [file.path, file.isDir])).toEqual([['Photos', true]]));
  });

  it('offers a filter in a long folder', async () => {
    server.route('GET', '/api/files/Many', () => ({ files: Array.from({ length: 14 }, (_, index) => entry(`file ${index + 1}.txt`, 10)) }));
    act(() => {
      void pickFiles({ title: 'Many files', start: 'Many', confirmLabel: (count) => `Pick (${count})` });
    });
    const dialog = await dialogNamed('Many files');
    const filter = await within(dialog).findByRole('searchbox', { name: 'Filter this folder' });
    // Numbers in names sort as numbers.
    expect(within(dialog).getAllByRole('listitem')[1]?.textContent).toContain('file 2.txt');
    fireEvent.input(filter, { target: { value: 'file 1' } });
    await waitFor(() => expect(within(dialog).getAllByRole('listitem')).toHaveLength(6)); // 1, 10–14
    fireEvent.input(filter, { target: { value: 'nothing' } });
    await within(dialog).findByText('Nothing in this folder matches');
  });
});
