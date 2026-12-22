// polls.seal-now: the hidden action chat runs after linking a poll it made
// in an end-to-end chat, so the poll is sealed at once.
import { describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';

const movePoll = vi.fn((_id: string) => Promise.resolve(true));
vi.mock('./e2ee/migrate', () => ({ movePoll: (id: string) => movePoll(id) }));
vi.mock('@shell', () => ({ navigate: vi.fn() }));

const { default: actions } = await import('./actions');
const hook = actions.find((action) => action.id === 'polls.seal-now')!;
const ctx = (selection: ActionContext['selection']) => ({ section: 'chat', selection }) as unknown as ActionContext;

describe('polls.seal-now', () => {
  it('is never offered, and seals the poll it is given', async () => {
    expect(hook.when(ctx([]))).toBe(false);
    await hook.run(ctx([{ kind: 'polls.poll', id: 'X1' }]));
    expect(movePoll).toHaveBeenCalledWith('X1');
  });

  it('ignores anything else', async () => {
    movePoll.mockClear();
    await hook.run(ctx([{ kind: 'lists.list', id: 'X2' }]));
    await hook.run(ctx([]));
    expect(movePoll).not.toHaveBeenCalled();
  });
});
