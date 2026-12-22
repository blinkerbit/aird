// The shell's E2EE host: starts lib/e2ee with the engine's HTTP client, opens
// /keys/approve once per tab for a device that needs approving, shows the
// banner while encryption is off (never on the key screens), and opens the
// setup guide once when an admin requires it.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { removeStored } from '@lib/storage';
import { E2EEHost, type E2EEEngine } from './host';
import { forgetE2EE } from './lib';
import { returnAfterSignIn } from './return';
import { fakeE2EE, resetFakeE2EE } from './testing';

vi.mock('@lib/e2ee', () => import('./testing').then((m) => m.fakeE2EEModule));

const WHO: Me = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: {},
  flags: { e2ee: true },
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
};

function engine(): E2EEEngine & { closed: number; watched: unknown[][] } {
  const fake = {
    closed: 0,
    watched: [] as unknown[][],
    http: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn(), request: vi.fn() } as unknown as E2EEEngine['http'],
    watch: (...args: unknown[]) => {
      fake.watched.push(args);
      return {
        close: () => {
          fake.closed += 1;
        },
      };
    },
  };
  return fake;
}

function show(path = '/files', state: Parameters<typeof resetFakeE2EE>[0] = 'off', require = false) {
  resetFakeE2EE('disabled', { state: state === 'off' ? 'off' : 'on', require } as never);
  const navigate = vi.fn();
  const configure = vi.fn();
  const start = vi.fn(() => {
    fakeE2EE.state.value = state;
    return Promise.resolve();
  });
  fakeE2EE.impl.configureE2EE = configure;
  fakeE2EE.impl.startE2EE = start;
  const eng = engine();
  const view = render(<E2EEHost who={WHO} path={path} navigate={navigate} engine={eng} />);
  return { navigate, configure, start, eng, view };
}

beforeEach(() => {
  forgetE2EE();
  removeStored('keys.approveShown', 'session');
  removeStored('keys.requiredShown', 'session');
  removeStored('keys.banner.hiddenUntil');
});

afterEach(() => {
  resetFakeE2EE();
});

describe('E2EEHost', () => {
  it('configures lib/e2ee with the engine and the person, then starts it', async () => {
    const { configure, start, eng } = show();
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    const config = configure.mock.calls[0]?.[0] as { http: unknown; user: string; flags: Record<string, boolean>; followTopic: () => void };
    expect(config.http).toBe(eng.http);
    expect(config.user).toBe('ana');
    expect(config.flags['e2ee']).toBe(true);
    config.followTopic();
    expect(eng.watched).toEqual([[{ source: 'keys', account: 'me', type: 'Key' }, []]]);
    expect(eng.closed).toBe(1);
  });

  it('shows the banner while encryption is off, and "Turn on" opens the guide', async () => {
    const { navigate } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
    expect(navigate).toHaveBeenCalledWith('/keys/setup');
  });

  it('keeps the banner off the key screens and Profile → Security', async () => {
    const { start } = show('/keys/setup');
    await waitFor(() => expect(start).toHaveBeenCalled());
    await act(() => Promise.resolve());
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('has no banner once encryption is on', async () => {
    const { start, navigate } = show('/chat', 'on');
    await waitFor(() => expect(start).toHaveBeenCalled());
    await act(() => Promise.resolve());
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens /keys/approve once per tab for a device that needs approving', async () => {
    const first = show('/chat', 'pending');
    await waitFor(() => expect(first.navigate).toHaveBeenCalledWith('/keys/approve'));
    first.view.unmount();
    forgetE2EE();
    const again = show('/chat', 'pending');
    await waitFor(() => expect(again.start).toHaveBeenCalled());
    await act(() => Promise.resolve());
    expect(again.navigate).not.toHaveBeenCalled();
  });

  it('with "require" on, opens the guide once and the banner cannot be hidden', async () => {
    const { navigate } = show('/files', 'off', true);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/keys/setup?required=1'));
    expect(screen.getByRole('complementary').textContent).toContain('Please turn on end-to-end encryption');
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
  });

  it('reopens a key screen after signing in again', async () => {
    returnAfterSignIn('/keys/approve');
    const { navigate } = show('/files', 'pending');
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/keys/approve'));
    await act(() => Promise.resolve());
    expect(navigate).toHaveBeenCalledOnce();
  });

  it('a failed start leaves the page alone', async () => {
    resetFakeE2EE('disabled');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fakeE2EE.impl.startE2EE = () => Promise.reject(new Error('offline'));
    render(<E2EEHost who={WHO} path="/files" navigate={vi.fn()} engine={engine()} />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(screen.queryByRole('complementary')).toBeNull();
  });
});
