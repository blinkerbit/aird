// files.vault-save: other sections (chat's end-to-end files) hand bytes they
// opened on this device to Encrypted storage as files.path refs with a blob:
// URL, and the bytes are saved encrypted into its top folder.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';

const fake = vi.hoisted(() => {
  const flags: Record<string, boolean> = { e2ee: true };
  return {
    me: { user: { username: 'ann' }, flags },
    state: { value: 'on' },
    blobs: new Map<string, Blob>(),
    uploaded: [] as { folder: string; files: File[] }[],
    roots: 0,
  };
});

vi.mock('@shell', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMe: () => fake.me,
}));
vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    http: {
      get: (url: string) => {
        const blob = fake.blobs.get(url);
        return blob ? Promise.resolve(blob) : Promise.reject(new Error('gone'));
      },
    },
  }),
}));
vi.mock('./data', () => ({
  e2eeLib: () => Promise.resolve({ e2ee: { state: fake.state } }),
  ensureRoot: () => {
    fake.roots += 1;
    return Promise.resolve();
  },
}));
vi.mock('./ops', () => ({
  moveIn: vi.fn(),
  moveOut: vi.fn(),
  uploadFiles: (folder: string, files: File[]) => {
    fake.uploaded.push({ folder, files });
    return Promise.resolve({ done: files.length, failed: 0, cancelled: 0 });
  },
}));

const { default: actions } = await import('../actions');
const action = actions.find((def) => def.id === 'files.vault-save');

const ctx = (selection: ActionContext['selection']): ActionContext => ({
  section: 'chat',
  route: '/chat',
  selection,
});
const bytes = (url: string, name: string) => ({
  kind: 'files.path' as const,
  id: name,
  title: name,
  url,
});

beforeEach(() => {
  fake.me.flags['e2ee'] = true;
  fake.state.value = 'on';
  fake.blobs.clear();
  fake.uploaded.length = 0;
  fake.roots = 0;
});

describe('files.vault-save', () => {
  it('applies to bytes handed over as blob: URLs, only with the flag on', () => {
    if (!action) throw new Error('no action');
    expect(action.when(ctx([bytes('blob:x', 'a.pdf')]))).toBe(true);
    expect(action.when(ctx([]))).toBe(false);
    // A path on the server is Files' own Move to Encrypted storage, never this.
    expect(action.when(ctx([{ kind: 'files.path', id: 'docs/a.pdf', url: '/files/docs/a.pdf' }]))).toBe(false);
    expect(action.when(ctx([bytes('blob:x', 'a.pdf'), { kind: 'chat.message', id: 'm1' }]))).toBe(false);
    fake.me.flags['e2ee'] = false;
    expect(action.when(ctx([bytes('blob:x', 'a.pdf')]))).toBe(false);
  });

  it('saves the bytes, under their names, into the top folder of Encrypted storage', async () => {
    if (!action) throw new Error('no action');
    fake.blobs.set('blob:one', new Blob(['hello'], { type: 'text/plain' }));
    fake.blobs.set('blob:two', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
    await action.run(ctx([bytes('blob:one', 'notes.txt'), bytes('blob:two', 'photo.png')]));
    expect(fake.roots).toBe(1);
    expect(fake.uploaded).toHaveLength(1);
    const [batch] = fake.uploaded;
    expect(batch?.folder).toBe('root');
    expect(batch?.files.map((file) => [file.name, file.type, file.size])).toEqual([
      ['notes.txt', 'text/plain', 5],
      ['photo.png', 'image/png', 3],
    ]);
    expect(await batch?.files[0]?.text()).toBe('hello');
  });

  it('saves nothing while this device has no keys', async () => {
    if (!action) throw new Error('no action');
    fake.state.value = 'locked';
    fake.blobs.set('blob:one', new Blob(['hello']));
    await action.run(ctx([bytes('blob:one', 'notes.txt')]));
    expect(fake.uploaded).toHaveLength(0);
    expect(fake.roots).toBe(0);
  });
});
