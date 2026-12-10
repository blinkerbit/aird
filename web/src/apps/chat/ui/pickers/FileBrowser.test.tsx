import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatApi } from '../../data/api';
import { FileBrowserDialog, type FileBrowserDialogProps } from './FileBrowser';

const TREE: Record<string, { name: string; is_dir: boolean }[]> = {
  '': [
    { name: 'notes.txt', is_dir: false },
    { name: 'photos', is_dir: true },
    { name: 'b.txt', is_dir: false },
    { name: 'docs', is_dir: true },
  ],
  docs: [
    { name: 'report.pdf', is_dir: false },
    { name: 'sub', is_dir: true },
  ],
  photos: [],
};

function serve() {
  return vi.spyOn(chatApi, 'listFolder').mockImplementation((rel: string) => {
    const files = TREE[rel];
    return files ? Promise.resolve({ files }) : Promise.reject(Object.assign(new Error('Not found'), { status: 404 }));
  });
}

async function setup(props: Partial<FileBrowserDialogProps> = {}) {
  const onPick = vi.fn();
  const onClose = vi.fn();
  render(<FileBrowserDialog open onClose={onClose} onPick={onPick} {...props} />);
  await act(async () => {
    await Promise.resolve();
  });
  return { onPick, onClose };
}

const names = () => screen.queryAllByRole('option').map((o) => o.getAttribute('aria-label') ?? o.textContent);
const option = (name: string) => screen.getByRole('option', { name });
const check = (name: string) => option(name).querySelector('.chat-browse-check') as HTMLElement;

afterEach(() => vi.restoreAllMocks());

describe('FileBrowserDialog', () => {
  it('lists folders first, opens a folder, and goes back through the breadcrumbs', async () => {
    const list = serve();
    await setup();
    expect(await screen.findByRole('option', { name: 'docs, folder' })).toBeTruthy();
    expect(names()).toEqual(['docs, folder', 'photos, folder', 'b.txt', 'notes.txt']);
    expect(screen.getByRole('listbox', { name: 'Files in Home' }).getAttribute('aria-multiselectable')).toBe('true');
    fireEvent.click(option('docs, folder'));
    expect(await screen.findByRole('option', { name: 'report.pdf' })).toBeTruthy();
    expect(list).toHaveBeenLastCalledWith('docs', expect.any(AbortSignal));
    const crumbs = screen.getByRole('navigation', { name: 'Folder path' });
    expect(within(crumbs).getByRole('button', { name: 'docs' }).getAttribute('aria-current')).toBe('location');
    fireEvent.click(within(crumbs).getByRole('button', { name: 'Home' }));
    expect(await screen.findByRole('option', { name: 'notes.txt' })).toBeTruthy();
    // Back within 8 s: the root listing comes from the cache.
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('chooses files and folders across folders and returns relative paths', async () => {
    serve();
    const { onPick, onClose } = await setup();
    await screen.findByRole('option', { name: 'docs, folder' });
    fireEvent.click(check('docs, folder'));
    fireEvent.click(option('notes.txt'));
    expect(option('docs, folder').getAttribute('aria-selected')).toBe('true');
    expect(option('notes.txt').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(option('docs, folder'));
    fireEvent.click(await screen.findByRole('option', { name: 'report.pdf' }));
    expect(screen.getByText('3 selected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
    expect(onPick).toHaveBeenCalledWith([
      { path: 'docs', isDir: true },
      { path: 'notes.txt', isDir: false },
      { path: 'docs/report.pdf', isDir: false },
    ]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('works from the keyboard', async () => {
    const list = serve();
    const { onPick } = await setup();
    const docs = await screen.findByRole('option', { name: 'docs, folder' });
    docs.focus();
    fireEvent.keyDown(docs, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(option('photos, folder'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' });
    expect(document.activeElement).toBe(option('notes.txt'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: ' ' });
    expect(option('notes.txt').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter' });
    expect(await screen.findByText('This folder is empty')).toBeTruthy();
    expect(list).toHaveBeenLastCalledWith('photos', expect.any(AbortSignal));
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Backspace' });
    await waitFor(() => expect(document.activeElement).toBe(option('docs, folder')));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter', ctrlKey: true });
    expect(onPick).toHaveBeenCalledWith([{ path: 'notes.txt', isDir: false }]);
  });

  it('keeps to the limit and filters the folder', async () => {
    serve();
    await setup({ limit: 1 });
    await screen.findByRole('option', { name: 'notes.txt' });
    fireEvent.click(option('notes.txt'));
    fireEvent.click(option('b.txt'));
    expect(screen.getByText('Up to 1 files per message')).toBeTruthy();
    expect(option('b.txt').getAttribute('aria-selected')).toBe('false');
    const filter = screen.getByRole('searchbox', { name: 'Filter this folder' });
    fireEvent.input(filter, { target: { value: 'NOT' } });
    expect(names()).toEqual(['notes.txt']);
    fireEvent.input(filter, { target: { value: 'zz' } });
    expect(screen.getByText('Nothing here matches “zz”')).toBeTruthy();
  });

  it("shows the server's error and tries again", async () => {
    const list = vi
      .spyOn(chatApi, 'listFolder')
      .mockRejectedValueOnce(Object.assign(new Error('Disk unavailable'), { status: 500 }))
      .mockResolvedValue({ files: TREE[''] ?? [] });
    await setup();
    expect(await screen.findByText('Disk unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('option', { name: 'notes.txt' })).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('chooses a folder to save into in folder mode', async () => {
    serve();
    const { onPick, onClose } = await setup({ mode: 'folder' });
    expect(screen.getByText('Save to a folder in your Aird')).toBeTruthy();
    await screen.findByRole('option', { name: 'docs, folder' });
    expect(names()).toEqual(['docs, folder', 'photos, folder']);
    expect(screen.getByRole('listbox').getAttribute('aria-multiselectable')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save here' }));
    expect(onPick).toHaveBeenLastCalledWith([{ path: '', isDir: true }]);
    fireEvent.click(option('docs, folder'));
    expect(await screen.findByRole('option', { name: 'sub, folder' })).toBeTruthy();
    expect(screen.getByText('Saving to /docs')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save here' }));
    expect(onPick).toHaveBeenLastCalledWith([{ path: 'docs', isDir: true }]);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('takes its own title and confirm label', async () => {
    serve();
    await setup({ mode: 'folder', title: 'Copy to', confirmLabel: 'Copy here' });
    expect(screen.getByText('Copy to')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy here' })).toBeTruthy();
  });
});
