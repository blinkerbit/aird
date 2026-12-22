// End to end (the e2ee flag): a reference whose title is sealed opens on this
// device as the mail is sent, and the sender is told first that it goes out
// readable; one this device can't open goes as its token only. Plain titles
// go as before, with no question. lib/e2ee is a small stand-in here.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefToken, ResolvedRef } from '@contracts/refs';
import { forgetOpened } from '@kit/ref/sealed';
import { confirmReadable, isSendCancelled, linkTokensInText, resolveTokens, SendCancelled } from './refs';

const SEALED = `e2e1.2.${'A'.repeat(16)}.${'B'.repeat(40)}`;
const LOCKED_ONE = `e2e1.2.${'C'.repeat(16)}.${'D'.repeat(40)}`;

const fake = vi.hoisted(() => ({ answers: [] as ResolvedRef[], loads: 0, opened: new Map<string, string>() }));

vi.mock('@lib/refs/resolve', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveNow: (tokens: readonly RefToken[]) => Promise.resolve(tokens.map((token) => fake.answers.find((item) => item.name === token.name))),
}));

const confirm = vi.fn<(options: unknown) => Promise<boolean>>();
vi.mock('@kit/dialog', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), confirmDialog: (options: unknown) => confirm(options) }));

vi.mock('@lib/e2ee', async () => {
  fake.loads += 1;
  const { signal } = await import('@preact/signals');
  return {
    e2ee: { state: signal('on'), me: signal(null), deviceId: signal('dev') },
    space: (id: string) => ({
      id,
      open: (field: string, sealed: string) => {
        const text = fake.opened.get(`${id}|${field}|${sealed}`);
        return text === undefined ? Promise.reject(new Error('no_key')) : Promise.resolve(text);
      },
    }),
    openSafe: async (handle: { open(field: string, sealed: string): Promise<string> }, field: string, value: string) => {
      try {
        return await handle.open(field, value);
      } catch {
        return '🔒';
      }
    },
    search: { put: () => Promise.resolve() },
  };
});

const ok = (name: string, title: string, more: Partial<ResolvedRef> = {}): ResolvedRef => ({ kind: 'list', name, state: 'ok', canOpen: true, title, ...more });

beforeEach(() => {
  forgetOpened();
  fake.opened.clear();
  confirm.mockReset();
  fake.answers = [ok('groceries', 'Groceries'), ok('secret', SEALED, { space: 'list:L1', field: 'title' }), ok('closed', LOCKED_ONE, { space: 'list:L2', field: 'title' })];
  fake.opened.set(`list:L1|title|${SEALED}`, 'Surprise party');
});

describe('references in a mail as it is sent', () => {
  it('sends plain titles as before, with nothing to ask and no crypto loaded', async () => {
    const loadsBefore = fake.loads;
    const { resolved, readable } = await resolveTokens([{ kind: 'list', name: 'groceries' }]);
    expect(readable).toEqual([]);
    expect(resolved.get('list:groceries')?.title).toBe('Groceries');
    expect(fake.loads).toBe(loadsBefore);
  });

  it('opens a sealed title here and says it would go out readable', async () => {
    const { resolved, readable } = await resolveTokens([
      { kind: 'list', name: 'groceries' },
      { kind: 'list', name: 'secret' },
    ]);
    expect(readable).toEqual(['Surprise party']);
    expect(resolved.get('list:secret')?.title).toBe('Surprise party');
    const text = linkTokensInText('Bring $$secret', (token) => resolved.get(`${token.kind}:${token.name}`) ?? null, new Map(), new Map(), 'https://aird.example');
    expect(text).toContain('Surprise party (list) <https://aird.example/r/list/secret>');
    expect(text).not.toContain('e2e1.');
  });

  it("writes one this device can't open as its token only: never its ciphertext", async () => {
    const { resolved, readable } = await resolveTokens([{ kind: 'list', name: 'closed' }]);
    expect(readable).toEqual([]);
    expect(resolved.get('list:closed')?.title).toBe('');
    const text = linkTokensInText('See $$closed', (token) => resolved.get(`${token.kind}:${token.name}`) ?? null, new Map(), new Map(), 'https://aird.example');
    expect(text).toBe('See $$closed <https://aird.example/r/list/closed>');
  });

  it('asks first, in plain words, once per title', async () => {
    confirm.mockResolvedValue(false);
    expect(await confirmReadable(['Surprise party', 'Surprise party'])).toBe(false);
    const asked = confirm.mock.calls[0]?.[0] as { title: string; body: string; confirmLabel: string };
    expect(asked.body).toBe("This goes out readable: 'Surprise party' is end-to-end in Aird.");
    expect(asked.confirmLabel).toBe('Send anyway');
    expect(isSendCancelled(new SendCancelled())).toBe(true);
    expect(isSendCancelled(new Error('other'))).toBe(false);
  });
});
