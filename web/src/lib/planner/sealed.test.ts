import { signal } from '@preact/signals';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = signal<'disabled' | 'on' | 'locked'>('on');
const open = vi.fn((field: string, value: string) => Promise.resolve(`${field}=${value.slice(-4)}`));
const space = vi.fn((id: string) => ({ id, open: (field: string, value: string) => open(field, value) }));

vi.mock('@lib/e2ee', () => ({
  e2ee: { state },
  space: (id: string) => space(id),
  openSafe: async (handle: { open(field: string, value: string): Promise<string> }, field: string, value: string) => {
    try {
      return await handle.open(field, value);
    } catch {
      return '🔒';
    }
  },
}));

const { forgetOpened, isSealedText, LOCKED_TEXT, openListTitle, openTaskText } = await import('./sealed');

const SEALED = 'e2e1.3.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBwxyz';

afterEach(() => {
  forgetOpened();
  state.value = 'on';
  open.mockClear();
  space.mockClear();
});

describe('planner sealed words', () => {
  it('knows a sealed value', () => {
    expect(isSealedText(SEALED)).toBe(true);
    expect(isSealedText('Buy milk')).toBe(false);
    expect(isSealedText(null)).toBe(false);
  });

  it('gives plain words back as they are, without loading keys', async () => {
    await expect(openTaskText({ id: 'i1', listId: 'l1', text: 'Buy milk' })).resolves.toBe('Buy milk');
    expect(space).not.toHaveBeenCalled();
  });

  it('opens a task and a list title in the list space, once per value', async () => {
    await expect(openTaskText({ id: 'i1', listId: 'l1', text: SEALED })).resolves.toBe('item:i1:text=wxyz');
    await openTaskText({ id: 'i1', listId: 'l1', text: SEALED });
    expect(open).toHaveBeenCalledTimes(1);
    expect(space).toHaveBeenCalledWith('list:l1');
    await expect(openListTitle({ id: 'l2', title: `${SEALED}2` })).resolves.toBe('title=xyz2');
  });

  it('shows locked when this device has no keys, and tries again later', async () => {
    state.value = 'locked';
    await expect(openTaskText({ id: 'i1', listId: 'l1', text: SEALED })).resolves.toBe(LOCKED_TEXT);
    state.value = 'on';
    await expect(openTaskText({ id: 'i1', listId: 'l1', text: SEALED })).resolves.toBe('item:i1:text=wxyz');
  });

  it('shows locked when a value will not open', async () => {
    open.mockRejectedValueOnce(new Error('bad'));
    await expect(openTaskText({ id: 'i2', listId: 'l1', text: SEALED })).resolves.toBe(LOCKED_TEXT);
  });
});
