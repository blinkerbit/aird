// Encrypted storage's part of every page: the walk starts once the page has
// settled, for people with the e2ee flag only, and stops with the page part.
import { render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ flags: { e2ee: true }, start: vi.fn(() => true), stop: vi.fn() }));

vi.mock('@shell', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMe: () => ({ user: { username: 'ann' }, flags: fake.flags }),
}));
vi.mock('./catchup', () => ({ startVaultCatchUp: fake.start, stopVaultCatchUp: fake.stop }));

const { default: VaultAlwaysOn } = await import('./AlwaysOn');

afterEach(() => {
  vi.useRealTimers();
  fake.start.mockClear();
  fake.stop.mockClear();
});

describe('on every page', () => {
  it('starts the walk after the page settles, and stops it with the page part', async () => {
    vi.useFakeTimers();
    fake.flags['e2ee'] = true;
    const shown = render(<VaultAlwaysOn />);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(fake.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(fake.start).toHaveBeenCalledWith({ settleMs: 0 }));
    shown.unmount();
    // Preact 11 runs effect cleanups a moment after unmounting.
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.stop).toHaveBeenCalled();
  });

  it('does nothing with the flag off', async () => {
    vi.useFakeTimers();
    fake.flags['e2ee'] = false;
    render(<VaultAlwaysOn />);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.start).not.toHaveBeenCalled();
  });
});
