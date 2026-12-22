// The guest page against a fake server: a whole folder, picked files, a
// password link, and links that ended or lost part of their fragment.
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttp } from '@engine/guest';
import { b64u } from '@lib/e2ee/crypto/bytes';
import { setHttp } from './api';
import { bytesOf, fakeServer, keyLink, makeObject, newId, newKey, passwordLink, sealManifest } from './fakes';
import { GuestVault, shareIdOf } from './GuestVault';
import { setArgon2ParamsForTests } from './link';

const SHARE = newId();
const FOLDER = newId();
const WEAK = { m: 8, t: 1, p: 1 };

function serve(objects: Record<string, Uint8Array>, extra: Parameters<typeof fakeServer>[2] = {}) {
  const server = fakeServer(SHARE, objects, extra);
  setHttp(createHttp({ xsrf: () => '', fetch: (input, init) => server.fetch(input, init), base: 'http://aird.test' }));
  return server;
}

async function wholeFolder() {
  const folderKey = newKey();
  const text = new TextEncoder().encode('hello from the vault');
  const a = await makeObject(text, folderKey);
  const b = await makeObject(bytesOf(2000), folderKey);
  const [ida, idb] = [newId(), newId()];
  const manifest = {
    v: 1,
    folder: FOLDER,
    parent: 'root',
    name: 'Taxes 2026',
    rev: 4,
    entries: {
      [ida]: { kind: 'file', name: 'notes.txt', type: 'text/plain', size: text.length, mtime: 1, thumb: null, text: true },
      [idb]: { kind: 'file', name: 'scan.bin', type: 'application/octet-stream', size: 2000, mtime: 2, thumb: null, text: false },
      [newId()]: { kind: 'folder', name: 'Receipts', key: b64u(newKey()) },
    },
    keys: [],
  };
  const box = await sealManifest(folderKey, 'ana', FOLDER, manifest);
  return { folderKey, objects: { [ida]: a.cipher, [idb]: b.cipher }, box };
}

describe('the vault guest page', () => {
  afterEach(() => {
    setHttp(null);
    setArgon2ParamsForTests(null);
  });

  it('finds the share id on the page or in the path', () => {
    const root = document.createElement('div');
    root.dataset['share'] = SHARE;
    expect(shareIdOf(root, '/v/other')).toBe(SHARE);
    expect(shareIdOf(null, `/v/${SHARE}`)).toBe(SHARE);
    expect(shareIdOf(null, '/v/../x')).toBe('');
  });

  it('lists a whole folder and shows a text file decrypted', async () => {
    const { folderKey, objects, box } = await wholeFolder();
    const server = serve(objects, { manifest: box });
    const hash = await keyLink(folderKey, SHARE, { v: 1, owner: 'ana', folder: FOLDER, name: 'Taxes' });
    render(<GuestVault shareId={SHARE} hash={hash} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Taxes 2026' })).toBeTruthy();
    expect(screen.getByText('notes.txt')).toBeTruthy();
    expect(screen.getByText('scan.bin')).toBeTruthy();
    expect(screen.getByText("1 folder isn't part of this link.")).toBeTruthy();
    expect(screen.getByText(/2 files/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open notes.txt' }));
    expect(await screen.findByText('hello from the vault')).toBeTruthy();
    // Only ciphertext ever left the server, and only from the public routes.
    expect(server.asked.every((path) => path.startsWith(`/api/public/vault/${SHARE}`))).toBe(true);
  });

  it('lists picked files with their own keys and downloads one decrypted', async () => {
    const plain = bytesOf(3000, 9);
    const made = await makeObject(plain, newKey());
    const id = newId();
    const linkKey = newKey();
    serve({ [id]: made.cipher });
    const note = { v: 1, owner: 'ana', folder: FOLDER, name: 'For Ravi', files: [{ id, name: 'plan.bin', type: '', size: 3000, key: b64u(made.fileKey) }, { id: newId(), name: 'gone.txt', type: 'text/plain', size: 1, key: b64u(newKey()) }] };
    const saved: Blob[] = [];
    const make = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      saved.push(blob as Blob);
      return 'blob:fake';
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    render(<GuestVault shareId={SHARE} hash={await keyLink(linkKey, SHARE, note)} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'For Ravi' })).toBeTruthy();
    expect(screen.getByText('No longer available')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Download plan.bin' }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(make).toHaveBeenCalled();
    expect(new Uint8Array(await saved[0]!.arrayBuffer())).toEqual(plain);
    expect(saved[0]!.type).toBe('application/octet-stream');
  });

  it('asks for the password, says when it is wrong, then opens', async () => {
    setArgon2ParamsForTests(WEAK);
    const { folderKey, objects, box } = await wholeFolder();
    serve(objects, { manifest: box });
    const hash = await passwordLink(folderKey, SHARE, { v: 1, owner: 'ana', folder: FOLDER, name: '' }, 'sesame', WEAK);
    render(<GuestVault shareId={SHARE} hash={hash} />);
    const field = await screen.findByLabelText('Password');
    fireEvent.input(field, { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText("That password doesn't open this link. Check it and try again.")).toBeTruthy();
    fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'sesame' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Taxes 2026' })).toBeTruthy();
  });

  it('says when a link was turned off or has expired', async () => {
    const hash = await keyLink(newKey(), SHARE, { v: 1, owner: 'ana', folder: FOLDER, name: '' });
    serve({}, { status: 410, error: 'revoked' });
    const first = render(<GuestVault shareId={SHARE} hash={hash} />);
    expect(await screen.findByRole('heading', { name: 'This link was turned off' })).toBeTruthy();
    first.unmount();
    serve({}, { status: 410, error: 'expired' });
    render(<GuestVault shareId={SHARE} hash={hash} />);
    expect(await screen.findByRole('heading', { name: 'This link has expired' })).toBeTruthy();
  });

  it('calls a cut or wrong fragment incomplete, and a re-locked folder stale', async () => {
    const { folderKey, objects, box } = await wholeFolder();
    serve(objects, { manifest: box });
    const hash = await keyLink(folderKey, SHARE, { v: 1, owner: 'ana', folder: FOLDER, name: '' });
    const cut = render(<GuestVault shareId={SHARE} hash={hash.slice(0, 40)} />);
    expect(await screen.findByRole('heading', { name: 'This link is incomplete' })).toBeTruthy();
    cut.unmount();
    // The note opens, but the folder was locked again with another key since.
    const other = newKey();
    render(<GuestVault shareId={SHARE} hash={await keyLink(other, SHARE, { v: 1, owner: 'ana', folder: FOLDER, name: '' })} />);
    expect(await screen.findByRole('heading', { name: 'This link no longer opens these files' })).toBeTruthy();
  });
});
