// The downgrade check right after the page loads (a call answered from its
// notification): lib/e2ee hasn't started yet, so it waits for it (up to 5 s)
// rather than letting a plain answer through. lib/e2ee is a fake here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallSpace } from './e2ee';
import { EXPECT_START_MS, expectsE2EE, forgetGuestKeys } from './e2ee';
import { callE2EEHooksFor } from './hooks';

interface StateSignal {
  value: string;
  subscribe(listener: (value: string) => void): () => void;
}

const fake = vi.hoisted(() => ({ state: null as StateSignal | null, spaces: new Map<string, CallSpace>() }));

vi.mock('@lib/e2ee', async () => {
  const { signal } = await import('@preact/signals');
  const state: StateSignal = signal('disabled');
  fake.state = state;
  return { e2ee: { state }, space: (id: string) => fake.spaces.get(id) };
});

function state(): StateSignal {
  if (!fake.state) throw new Error('lib/e2ee not loaded');
  return fake.state;
}

/** meet or chat space whose state this device's keys know. */
function spaceKnown(id: string, e2e: boolean): void {
  fake.spaces.set(id, { stale: () => undefined, callKey: () => Promise.resolve(new Uint8Array(32)), epoch: 1, status: { value: { e2e } }, refresh: () => Promise.resolve() });
}

beforeEach(async () => {
  vi.useFakeTimers();
  await import('@lib/e2ee');
  state().value = 'disabled';
  fake.spaces.clear();
  forgetGuestKeys();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a call answered right after the page loads', () => {
  it('waits for the keys: they arrive 1 s later and the downgrade is refused', async () => {
    const hooks = callE2EEHooksFor(() => true);
    let answered: boolean | null = null;
    void hooks.expects('chat:c1').then((value) => {
      answered = value;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answered).toBeNull(); // still waiting, not "plain is fine"
    spaceKnown('chat:c1', true);
    state().value = 'on';
    await vi.advanceTimersByTimeAsync(0);
    expect(answered).toBe(true);
  });

  it('says false once the keys started without any on this device', async () => {
    const answer = expectsE2EE('chat:c1', { flagOn: true });
    await vi.advanceTimersByTimeAsync(500);
    state().value = 'off';
    await vi.advanceTimersByTimeAsync(0);
    expect(await answer).toBe(false);
  });

  it('gives up after 5 s, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    spaceKnown('chat:c1', true);
    const answer = expectsE2EE('chat:c1', { flagOn: true });
    await vi.advanceTimersByTimeAsync(EXPECT_START_MS - 10);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    expect(await answer).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('did not start in time'), 'chat:c1');
  });

  it('doesn’t wait at all with the flag off', async () => {
    const answer = callE2EEHooksFor(() => false).expects('chat:c1');
    expect(await answer).toBe(false);
    expect(await expectsE2EE('chat:c1', { flagOn: false })).toBe(false);
  });
});
