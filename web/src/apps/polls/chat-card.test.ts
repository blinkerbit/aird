// polls.chat-card: the hidden action chat runs for a poll it just made in an
// end-to-end chat, so the card goes in sealed with its words (the same as
// Share to chat) before chat links it; without keys here, nothing is posted.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';

const http = vi.hoisted(() => ({ post: vi.fn((_url: string, _body: unknown) => Promise.resolve({})) }));
const lib = vi.hoisted(() => ({ on: true, sealed: [] as unknown[], pushes: [] as unknown[] }));
vi.mock('@engine', () => ({ getEngine: () => ({ http }) }));
vi.mock('@shell', () => ({
  navigate: vi.fn(),
  t: (key: string, vars?: Record<string, string>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  useMe: () => ({ user: { username: 'ana', displayName: 'Ana Silva' } }),
}));
vi.mock('./e2ee/sealed', () => ({
  looksSealed: () => false,
  LOCKED: '\u0000',
  shown: () => '',
  keysOn: () =>
    Promise.resolve(
      lib.on
        ? {
            space: () => ({
              sealJSON: (_field: string, value: unknown) => {
                lib.sealed.push(value);
                return Promise.resolve('e2e1.1.ivivivivivivivii.ctct');
              },
              sealPush: (words: unknown) => {
                lib.pushes.push(words);
                return Promise.resolve({ sealed: true });
              },
            }),
            signMessage: () => ({ dev: 'dev', sig: 'sig' }),
          }
        : null,
    ),
}));

const { default: actions } = await import('./actions');
const hook = actions.find((action) => action.id === 'polls.chat-card')!;
const ctx = (selection: ActionContext['selection']) => ({ section: 'chat', selection }) as unknown as ActionContext;
const both: ActionContext['selection'] = [
  { kind: 'polls.poll', id: 'X1', title: 'Lunch?' },
  { kind: 'chat.conversation', id: 'c 1' },
];

beforeEach(() => {
  http.post.mockClear();
  lib.on = true;
  lib.sealed = [];
  lib.pushes = [];
});

describe('polls.chat-card', () => {
  it('is never offered, and posts the sealed card with the words Share to chat uses', async () => {
    expect(hook.when(ctx(both))).toBe(false);
    await hook.run(ctx(both));
    expect(lib.sealed).toEqual([{ text: '', mentions: [], card: { kind: 'poll', id: 'X1', title: 'Lunch?' } }]);
    expect(lib.pushes).toEqual([{ title: 'Ana Silva', body: 'polls.chat.pushBody {"question":"Lunch?"}', url: '/chat?c=c%201' }]);
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post.mock.calls[0]?.[0]).toBe('/api/chat/conversations/c%201/cards');
    expect(http.post.mock.calls[0]?.[1]).toMatchObject({ kind: 'poll', id: 'X1', e2e: { v: 2, e: 1, dev: 'dev', sig: 'sig' }, push: { sealed: true } });
  });

  it('posts nothing without keys here (chat links it as before), or without the poll or the chat', async () => {
    lib.on = false;
    await hook.run(ctx(both));
    lib.on = true;
    await hook.run(ctx([both[0]!]));
    await hook.run(ctx([both[1]!]));
    expect(http.post).not.toHaveBeenCalled();
  });
});
