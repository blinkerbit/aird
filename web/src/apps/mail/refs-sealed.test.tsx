// A mail's read-only copy, end to end (the e2ee flag): one shared with an
// end-to-end place is sealed, opens on this device with the place's key, and
// shows as not loaded when it can't; a plain copy is read as before.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetOpened } from '@kit/ref/sealed';

const SEALED = `e2e1.1.${'A'.repeat(16)}.${'B'.repeat(40)}`;
const fake = vi.hoisted(() => ({ shares: new Map<string, unknown>(), json: new Map<string, unknown>() }));

vi.mock('@lib/refs/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchShare: (id: string) => Promise.resolve(fake.shares.get(id) ?? null),
}));

vi.mock('@lib/e2ee', async () => {
  const { signal } = await import('@preact/signals');
  return {
    e2ee: { state: signal('on'), me: signal(null), deviceId: signal('dev') },
    space: (id: string) => ({
      id,
      openJSON: (field: string, sealed: string) => {
        const value = fake.json.get(`${id}|${field}|${sealed}`);
        return value === undefined ? Promise.reject(new Error('no_key')) : Promise.resolve(value);
      },
    }),
  };
});

beforeEach(() => {
  forgetOpened();
  fake.shares.clear();
  fake.json.clear();
});

describe('a shared copy of a mail', () => {
  it('reads a plain copy as before', async () => {
    fake.shares.set('sh_1', { id: 'sh_1', snapshot: { subject: 'Invoice', text: 'Hi' } });
    const { sharedDetail } = await import('./refs-views');
    expect(await sharedDetail('sh_1', new AbortController().signal)).toEqual({ state: 'shared', shareId: 'sh_1', snapshot: { subject: 'Invoice', text: 'Hi' } });
  });

  it('opens a sealed copy with the place it was shared in', async () => {
    const share = { id: 'sh_2', snapshot: { e2e: SEALED, files: [{ size: 10 }] }, space: 'chat:C1', field: 'share:mail:invoice-ab12' };
    fake.shares.set('sh_2', share);
    fake.json.set(`chat:C1|share:mail:invoice-ab12|${SEALED}`, { subject: 'Invoice', text: 'Hi', attachments: [{ name: 'a.pdf', size: 10, type: 'application/pdf' }] });
    const { sharedDetail } = await import('./refs-views');
    const detail = await sharedDetail('sh_2', new AbortController().signal);
    expect(detail).toMatchObject({ state: 'shared', shareId: 'sh_2', snapshot: { subject: 'Invoice', text: 'Hi', files: [{ size: 10 }] }, sealed: share });
  });

  it("shows one this device can't open as not loaded", async () => {
    fake.shares.set('sh_3', { id: 'sh_3', snapshot: { e2e: SEALED }, space: 'chat:C2', field: 'share:mail:x' });
    const { sharedDetail } = await import('./refs-views');
    expect(await sharedDetail('sh_3', new AbortController().signal)).toEqual({ state: 'failed' });
  });
});
