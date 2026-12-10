// The first chat key waits for the always-on layer (it loads the OneDrive restore first), but not for ever.
import { afterEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => ({
  init: vi.fn((_user: string) => Promise.resolve({ kty: 'EC' })),
  encrypt: vi.fn(),
}));

vi.mock('@legacy/chat-e2e.js', () => {
  Object.assign(globalThis, { AirdChatE2E: engine });
  return {};
});

// The gate is once per page: a fresh copy of the module for each test.
const fresh = async () => {
  vi.resetModules();
  return import('./e2e');
};

afterEach(() => {
  vi.useRealTimers();
});

describe('the first chat key', () => {
  it('waits until the always-on layer is ready, then later calls go straight through', async () => {
    const e2e = await fresh();
    const first = e2e.initE2E('ana');
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.init).not.toHaveBeenCalled();
    e2e.firstKeyMayStart();
    await expect(first).resolves.toEqual({ kty: 'EC' });
    expect(engine.init).toHaveBeenCalledWith('ana');
    await e2e.initE2E('ana');
    expect(engine.init).toHaveBeenCalledTimes(2);
  });

  it('starts anyway after 4 seconds when nothing says so', async () => {
    vi.useFakeTimers();
    const e2e = await fresh();
    const first = e2e.initE2E('ana');
    await vi.advanceTimersByTimeAsync(3999);
    expect(engine.init).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toEqual({ kty: 'EC' });
  });

  it('is open already when the always-on layer was ready first', async () => {
    const e2e = await fresh();
    e2e.firstKeyMayStart();
    await expect(e2e.initE2E('ana')).resolves.toEqual({ kty: 'EC' });
  });
});
