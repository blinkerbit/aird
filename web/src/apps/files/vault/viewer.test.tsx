// A file opened in Encrypted storage's viewer goes into this device's search
// (./feed decides whether its words are there already).
import { render, screen, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import type { FolderView } from './data';
import type { FileEntry } from './model';

const fake = vi.hoisted(() => ({ fed: [] as { id: string; text: string }[] }));

vi.mock('@shell', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMe: () => ({ user: { username: 'ann' }, flags: { e2ee: true } }),
}));
vi.mock('./ops', () => ({
  readFile: () => Promise.resolve(new Blob(['quince loquat8080'], { type: 'text/plain' })),
  downloadEntry: vi.fn(),
  saveText: vi.fn(),
  keyOf: vi.fn(),
  cipherFetcher: vi.fn(),
}));
vi.mock('./feed', () => ({
  feedOnView: async (_view: FolderView, id: string, _entry: FileEntry, blob: Blob) => {
    fake.fed.push({ id, text: await blob.text() });
    return true;
  },
}));

const { VaultViewer } = await import('./VaultViewer');

describe('the viewer', () => {
  it('feeds a file it opened into search, once it shows', async () => {
    const id = 'A'.repeat(22);
    const entry: FileEntry = { kind: 'file', name: 'notes.txt', type: 'text/plain', size: 17, mtime: 1, thumb: null, text: false };
    const view: FolderView = {
      owner: 'ann',
      folder: 'root',
      rev: 1,
      manifest: { v: 1, folder: 'root', parent: null, name: '', rev: 1, gen: 0, entries: { [id]: entry }, keys: [] },
      key: new Uint8Array(32),
      parent: null,
    };
    render(<VaultViewer view={view} id={id} entry={entry} back="/files/.aird-vault" />);
    expect(await screen.findByText('quince loquat8080')).toBeTruthy();
    await waitFor(() => expect(fake.fed).toEqual([{ id, text: 'quince loquat8080' }]), { timeout: 5_000 });
  });
});
