// Chat's migration anchors the person in all their conversations before it
// looks at any space (a group made before the e2ee flag has no anchors, so its
// space would have no members), and doesn't do it again when it resumes.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MigrateContext } from '@lib/e2ee';

const calls: string[] = [];
const keysRequest = vi.fn((method: string, path: string) => {
  calls.push(`${method} ${path}`);
  return Promise.resolve({});
});

vi.mock('./lib', () => ({
  loadLib: () => Promise.resolve({ keysRequest }),
  chatSpaceOf: (id: string) => {
    calls.push(`space ${id}`);
    const status = { value: { e2e: false, ready: false } };
    return Promise.resolve({ status, refresh: () => Promise.resolve(), ensure: () => Promise.resolve(false) });
  },
}));
vi.mock('./legacy', () => ({ registerLegacySource: () => Promise.resolve() }));
vi.mock('./tidy', () => ({ tidyConversation: () => Promise.resolve({ cleaned: false }) }));
vi.mock('./tidied', () => ({ noteTidied: () => undefined }));
vi.mock('./state', () => ({ myName: () => 'ana' }));
vi.mock('../data/store', () => ({ me: { value: 'ana' } }));
vi.mock('../data/api', () => ({
  chatApi: {
    conversations: () => {
      calls.push('list');
      return Promise.resolve({ conversations: [{ id: 'b' }, { id: 'a' }] });
    },
  },
}));

const { default: migrate, SYNC_PATH, IDENTITY_PATH } = await import('./migrate');

function context(saved: Record<string, unknown> | null): MigrateContext {
  const ctx: MigrateContext = { saved, signal: new AbortController().signal, progress: () => Promise.resolve() };
  return ctx;
}

beforeEach(() => {
  calls.length = 0;
  keysRequest.mockClear();
});

describe('chat migration', () => {
  it('anchors the person in their conversations before the first space', async () => {
    await migrate(context(null));
    expect(calls[0]).toBe(`POST ${SYNC_PATH}`);
    expect(calls.slice(1, 4)).toEqual(['list', 'space a', 'space b']);
    expect(calls.at(-1)).toBe(`POST ${IDENTITY_PATH}`);
  });

  it('does not anchor again when it resumes after a batch', async () => {
    await migrate(context({ after: 'a', identity: false }));
    expect(calls).not.toContain(`POST ${SYNC_PATH}`);
    expect(calls).toContain('space b');
  });

  it('stops (to be tried again) when anchoring fails', async () => {
    keysRequest.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    await expect(migrate(context(null))).rejects.toThrow('offline');
    expect(calls).not.toContain('list');
  });
});
