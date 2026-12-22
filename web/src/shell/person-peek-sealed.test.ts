// The person hub, end to end (the e2ee flag): the server reads no sealed
// titles, so a sealed list, poll or meeting title comes as `sealedTitle` and
// opens on this device ('…' until then, '🔒' when it can't); an end-to-end
// meeting's calendar copy ("Aird meeting") shows once, not twice.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetOpened, openTitle } from '@kit/ref/sealed';
import { hubTitle, mergeMeetings, type HubMeeting } from './person-peek';

const SEALED = `e2e1.1.${'A'.repeat(16)}.${'B'.repeat(40)}`;
const fake = vi.hoisted(() => ({ opened: new Map<string, string>() }));

vi.mock('@lib/e2ee', async () => {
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

beforeEach(() => {
  forgetOpened();
  fake.opened.clear();
});

describe('hub titles', () => {
  it('shows a plain title as it is', () => {
    expect(hubTitle({ title: 'Groceries' })).toBe('Groceries');
  });

  it('opens a sealed one here', async () => {
    fake.opened.set(`list:L1|title|${SEALED}`, 'Surprise party');
    const row = { title: '', sealedTitle: SEALED, space: 'list:L1', field: 'title' };
    expect(hubTitle(row)).toBe('…');
    await openTitle({ title: SEALED, space: 'list:L1', field: 'title' });
    expect(hubTitle(row)).toBe('Surprise party');
  });

  it("shows the lock for one it can't open", async () => {
    const row = { title: '', sealedTitle: SEALED, space: 'poll:P9', field: 'question' };
    await openTitle({ title: SEALED, space: 'poll:P9', field: 'question' });
    expect(hubTitle(row)).toBe('🔒');
  });

  it("shows an end-to-end meeting once, not again as its calendar copy 'Aird meeting'", async () => {
    fake.opened.set(`meet:M1|title|${SEALED}`, 'Board prep');
    await openTitle({ title: SEALED, space: 'meet:M1', field: 'title' });
    const meeting: HubMeeting = { id: 'M1', slug: 'x', title: '', sealedTitle: SEALED, space: 'meet:M1', field: 'title', url: '/meet?id=M1', startsAt: '2026-12-22T10:00:00Z', endsAt: '2026-12-22T11:00:00Z', state: 'scheduled', live: false };
    const merged = mergeMeetings([meeting], [{ id: 'e1', account: 'a1', title: 'Aird meeting', start: '2026-12-22T10:00:00', timeZone: 'UTC' }]);
    expect(merged.map((item) => item.title)).toEqual(['Board prep']);
  });
});
