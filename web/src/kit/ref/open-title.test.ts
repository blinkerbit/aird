// openTitle: the opened text of a title that may be sealed, for code that
// isn't rendering (mail compose, the calendar editor). Plain titles come back
// at once without loading lib/e2ee; sealed ones once they open, or '🔒'.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRef } from '@contracts/refs';
import { forgetOpened, LOCKED, openTitle, withOpenedTitleNow } from './sealed';

const SEALED = `e2e1.1.${'A'.repeat(16)}.${'B'.repeat(40)}`;
const OTHER = `e2e1.1.${'C'.repeat(16)}.${'D'.repeat(40)}`;
const fake = vi.hoisted(() => ({ loads: 0, opened: new Map<string, string>(), searched: [] as unknown[] }));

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
    search: {
      put: (doc: unknown) => {
        fake.searched.push(doc);
        return Promise.resolve();
      },
    },
  };
});

beforeEach(() => {
  forgetOpened();
  fake.opened.clear();
  fake.searched.length = 0;
});

describe('openTitle', () => {
  it('gives a plain title back at once, without loading lib/e2ee', async () => {
    expect(await openTitle({ title: 'Groceries' })).toBe('Groceries');
    expect(await openTitle(null)).toBe('');
    expect(fake.loads).toBe(0);
  });

  it('opens a sealed title where it says, once', async () => {
    fake.opened.set(`list:L1|title|${SEALED}`, 'Surprise party');
    expect(await openTitle({ title: SEALED, space: 'list:L1', field: 'title' })).toBe('Surprise party');
    // The same value again comes from the tab's opened values.
    fake.opened.clear();
    expect(await openTitle({ title: SEALED, space: 'list:L1', field: 'title' })).toBe('Surprise party');
  });

  it("gives the lock for one this device can't open, or that doesn't say where it opens", async () => {
    expect(await openTitle({ title: OTHER, space: 'list:L2', field: 'title' })).toBe(LOCKED);
    expect(await openTitle({ title: OTHER })).toBe(LOCKED);
  });

  it('opens a resolved reference and puts it in the device search', async () => {
    fake.opened.set(`poll:P1|question|${SEALED}`, 'Lunch where?');
    const item = { kind: 'poll', name: 'lunch-ab12', state: 'ok', canOpen: true, title: SEALED, space: 'poll:P1', field: 'question' } as ResolvedRef;
    expect((await withOpenedTitleNow(item)).title).toBe('Lunch where?');
    await Promise.resolve();
    expect(fake.searched).toEqual([expect.objectContaining({ id: 'refs:poll:lunch-ab12', kind: 'refs', title: 'Lunch where?', url: '/r/poll/lunch-ab12' })]);
    const plain = { ...item, title: 'Plain' };
    expect(await withOpenedTitleNow(plain)).toBe(plain);
  });
});
