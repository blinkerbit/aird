// lists.seal-now: the hidden action chat runs after linking a list it made
// in an end-to-end chat, so the list is sealed at once.
import { describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';

const moveList = vi.fn((_id: string) => Promise.resolve(true));
vi.mock('./e2ee/migrate', () => ({ moveList: (id: string) => moveList(id) }));
vi.mock('@shell', () => ({ navigate: vi.fn() }));

const { default: actions } = await import('./actions');
const hook = actions.find((action) => action.id === 'lists.seal-now')!;
const ctx = (selection: ActionContext['selection']) => ({ section: 'chat', selection }) as unknown as ActionContext;

describe('lists.seal-now', () => {
  it('is never offered, and seals the list it is given', async () => {
    expect(hook.when(ctx([]))).toBe(false);
    await hook.run(ctx([{ kind: 'lists.list', id: 'X1' }]));
    expect(moveList).toHaveBeenCalledWith('X1');
  });

  it('ignores anything else', async () => {
    moveList.mockClear();
    await hook.run(ctx([{ kind: 'polls.poll', id: 'X2' }]));
    await hook.run(ctx([]));
    expect(moveList).not.toHaveBeenCalled();
  });
});
