// "Save to Files" for an end-to-end message: Encrypted storage is offered
// first (Files' shared action files.vault-save); a plain copy only when the
// person picks it or Encrypted storage isn't there.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext, ActionDef } from '@contracts/actions';
import type { Conversation, Message } from '../data/types';

const fake = vi.hoisted(() => ({
  action: null as null | { id: string; when: (ctx: unknown) => boolean },
  runs: [] as { selection: readonly { kind: string; id: string; title?: string; url?: string }[]; read: string[] }[],
  answer: true,
  asked: 0,
  revoked: [] as string[],
  blobs: new Map<string, Blob>(),
}));

vi.mock('@actions', () => ({
  actionContext: { value: { selection: [], section: 'chat', route: '/chat' } },
  ensureAction: () => Promise.resolve(fake.action ?? undefined),
  runAction: async (_def: ActionDef, ctx: ActionContext) => {
    // The action reads each blob: URL while it runs.
    const read = await Promise.all(ctx.selection.map((ref) => fake.blobs.get(ref.url ?? '')?.text() ?? Promise.resolve('')));
    fake.runs.push({ selection: ctx.selection, read });
    return true;
  },
}));
vi.mock('@kit/dialog', () => ({
  confirmDialog: () => {
    fake.asked += 1;
    return Promise.resolve(fake.answer);
  },
}));
vi.mock('@kit/toast', () => ({ toast: vi.fn() }));
vi.mock('@shell', () => ({ t: (key: string) => key }));
vi.mock('./files', () => ({
  MAX_OPEN_BYTES: 1024,
  indexOfObject: (attachments: readonly { original_name: string }[], id: string) => attachments.findIndex((a) => a.original_name === `${id}.e2e`),
  openFile: (_c: string, _m: string, index: number) => Promise.resolve(new Blob([`plain ${index}`], { type: 'text/plain' })),
}));
vi.mock('./state', async () => {
  const { signal } = await import('@preact/signals');
  return { opened: signal(new Map()) };
});

const { saveEncrypted } = await import('./save');
const { opened } = await import('./state');

const c = { id: 'c1' } as unknown as Conversation;
const m = { id: 'm1', metadata: { attachments: [{ original_name: 'o1.e2e' }, { original_name: 'o2.e2e' }] } } as unknown as Message;

beforeEach(() => {
  fake.action = { id: 'files.vault-save', when: (ctx) => ((ctx as ActionContext).selection[0]?.url ?? '').startsWith('blob:') };
  fake.runs.length = 0;
  fake.answer = true;
  fake.asked = 0;
  fake.revoked.length = 0;
  fake.blobs.clear();
  let n = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    n += 1;
    const url = `blob:test/${n}`;
    fake.blobs.set(url, blob as Blob);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    fake.revoked.push(url);
  });
  (opened as { value: ReadonlyMap<string, unknown> }).value = new Map([
    ['m1', { payload: { files: [{ id: 'o1', name: 'report.pdf', type: 'application/pdf', size: 7 }, { id: 'o2', name: 'notes.txt', type: 'text/plain', size: 7 }] } }],
  ]);
});

describe('saving an end-to-end file', () => {
  it('keeps it encrypted in Encrypted storage when the person chooses that', async () => {
    expect(await saveEncrypted(c, m, [0, 1])).toBe(true);
    expect(fake.asked).toBe(1);
    expect(fake.runs).toHaveLength(1);
    const [run] = fake.runs;
    expect(run?.selection.map((ref) => [ref.kind, ref.title])).toEqual([
      ['files.path', 'report.pdf'],
      ['files.path', 'notes.txt'],
    ]);
    expect(run?.read).toEqual(['plain 0', 'plain 1']);
    // The page's copies of the plaintext go once it is saved.
    expect(fake.revoked).toEqual(['blob:test/1', 'blob:test/2']);
  });

  it('goes on to a plain copy when the person picks that', async () => {
    fake.answer = false;
    expect(await saveEncrypted(c, m, [0])).toBe(false);
    expect(fake.runs).toHaveLength(0);
  });

  it('asks nothing when Encrypted storage is not there', async () => {
    fake.action = null;
    expect(await saveEncrypted(c, m, [0])).toBe(false);
    fake.action = { id: 'files.vault-save', when: () => false };
    expect(await saveEncrypted(c, m, [0])).toBe(false);
    expect(fake.asked).toBe(0);
  });
});
