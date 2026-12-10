// Uploads before any byte is sent (the kept transfer engine is stubbed): files
// over the server's size limit are refused with a message while the rest go,
// and a name already in the folder asks what to do; Keep both sends the new
// file under the next free name. (Which names each choice gives is in
// data/data.test.ts; the bytes going up is in e2e/files.)
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts, Toaster } from '@kit/toast';
import { maxFileSize } from '@lib/legacy/transfers';
import { resetFoldersForTests } from './data/folders';
import { uploadFile } from './data/transfers';
import { startUploads } from './uploads';

vi.mock('./data/transfers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  transferEngine: vi.fn(() => Promise.resolve({})),
  uploadFile: vi.fn(() => Promise.resolve('done')),
}));
vi.mock('@lib/legacy/transfers', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), maxFileSize: vi.fn(() => 0) }));

function row(name: string) {
  return { name, is_dir: false, size_bytes: 10, size_str: '10 B', modified_timestamp: 1_765_000_000, tags: [], is_shared: false };
}

function serve(names: readonly string[]) {
  const { server } = startTestEngine();
  server.route('GET', '/api/files/', () => ({ files: names.map(row), tag_colors: {}, can_tag: true }));
}

afterEach(() => {
  vi.mocked(uploadFile).mockClear();
  vi.mocked(maxFileSize).mockReturnValue(0);
  stopEngine();
  resetFoldersForTests();
  toasts.value = [];
});

describe('starting uploads', () => {
  it('refuses files over the size limit and sends the rest', async () => {
    vi.mocked(maxFileSize).mockReturnValue(5);
    serve([]);
    render(<Toaster />);
    const big = new File(['123456'], 'big.bin');
    const small = new File(['1'], 'small.txt');
    await startUploads('', [
      { file: big, path: 'big.bin' },
      { file: small, path: 'small.txt' },
    ]);
    expect(vi.mocked(uploadFile).mock.calls).toEqual([[small, '', 'small.txt']]);
    expect(screen.getByText('big.bin is bigger than the 5 B limit')).toBeTruthy();
    expect(screen.getByText('Uploaded 1 file to Files')).toBeTruthy();
  });

  it('asks about a name already there, and Keep both sends it under the next free name', async () => {
    serve(['notes.txt', 'notes (2).txt']);
    render(
      <>
        <DialogHost />
        <Toaster />
      </>,
    );
    const file = new File(['x'], 'notes.txt');
    const started = startUploads('', [{ file, path: 'notes.txt' }]);
    const ask = await screen.findByRole('dialog', { name: 'A file with that name is already here' });
    expect(ask.textContent).toContain('Files already has a file called notes.txt.');
    expect(uploadFile).not.toHaveBeenCalled();
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep both' }));
    await started;
    expect(vi.mocked(uploadFile).mock.calls).toEqual([[file, '', 'notes (3).txt']]);
    await waitFor(() => expect(screen.getByText('Uploaded 1 file to Files')).toBeTruthy());
  });
});
