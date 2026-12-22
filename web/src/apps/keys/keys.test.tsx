// The key screens against a fake lib/e2ee: the five-step setup guide (with
// the kit's PDF, print and locked email), approving this device (code, passkey,
// passphrase, recovery kit, start over), a device that was removed, a new
// recovery kit, and the guards (flag off, already on, slow start).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import type { Signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import type { RemovedNote } from '@lib/e2ee';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { forgetE2EE, loadE2EE } from '@kit/e2ee/lib';
import { takeReturn } from '@kit/e2ee/return';
import { fakeE2EE, resetFakeE2EE } from '@kit/e2ee/testing';
import { toasts, Toaster } from '@kit/toast';
import type * as ShellApi from '@shell';
import { LocationProvider } from 'preact-iso/router';
import KeysAlwaysOn, { keysWorker } from './AlwaysOn';
import KeysScreen from './KeysScreen';
import manifest from './manifest';

// The kit's fake, plus lib/e2ee's note that this device was removed.
vi.mock('@lib/e2ee', async () => {
  const { fakeE2EEModule } = await import('@kit/e2ee/testing');
  const { signal } = await import('@preact/signals');
  const removed = signal<RemovedNote | null>(null);
  return {
    ...fakeE2EEModule,
    e2ee: { ...fakeE2EEModule.e2ee, removed },
    forgetRemoved: () => {
      removed.value = null;
    },
  };
});

async function removedNote(): Promise<Signal<RemovedNote | null>> {
  return (await loadE2EE()).e2ee.removed;
}

const nav = vi.hoisted(() => ({
  urls: [] as string[],
  options: [] as ({ replace?: boolean; tile?: string | null } | undefined)[],
  tile: null as string | null,
  me: null as Me | null,
  signedOut: 0,
  workers: new Map<string, string>(),
}));
vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return {
    ...real,
    useMe: () => nav.me,
    workerUrl: (name: string) => nav.workers.get(name) ?? null,
    signOut: () => {
      nav.signedOut += 1;
      return Promise.resolve();
    },
    navigate: (url: string, options?: { replace?: boolean; tile?: string | null }) => {
      nav.urls.push(url);
      nav.options.push(options);
    },
    useTile: () => nav.tile,
  };
});

const WORDS = [
  'abandon', 'ability', 'able', 'about', 'above', 'absent', 'absorb', 'abstract', 'absurd', 'abuse', 'access', 'accident',
  'account', 'accuse', 'achieve', 'acid', 'acoustic', 'acquire', 'across', 'act', 'action', 'actor', 'actress', 'actual',
];
const ZERO_KIT = `${'abandon '.repeat(23)}art`;

const ME: Me = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: {},
  flags: { e2ee: true },
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
};

function show(page: string, query: Record<string, string> = {}) {
  const { server, engine } = startTestEngine();
  fakeE2EE.http = engine.http;
  render(
    <>
      <KeysScreen params={{ page }} query={query} />
      <DialogHost />
      <Toaster />
    </>,
  );
  return server;
}

/** Type into the field with this label. */
function type(label: string | RegExp, value: string) {
  fireEvent.input(screen.getByLabelText(label, { selector: 'input, textarea' }), { target: { value } });
}

/** The word the confirm step asks for ("Type word number 7 …"). */
function askedWord(words: readonly string[]): string {
  const n = Number(/word number (\d+)/.exec(screen.getByRole('heading', { name: 'Check your kit' }).closest('.keys-card')?.textContent ?? '')?.[1]);
  return words[n - 1] ?? '';
}

beforeEach(async () => {
  forgetE2EE();
  resetFakeE2EE('off');
  (await removedNote()).value = null;
  sessionStorage.clear();
  nav.me = ME;
  nav.urls = [];
  nav.options = [];
  nav.tile = null;
  nav.signedOut = 0;
  nav.workers.clear();
});

afterEach(() => {
  cleanup();
  stopEngine();
  toasts.value = [];
  nav.me = null;
});

describe('manifest', () => {
  it('is behind the e2ee flag, with no nav item', () => {
    expect(manifest).toMatchObject({ id: 'keys', flag: 'e2ee' });
    expect(manifest.nav).toBeUndefined();
    expect(manifest.routes.map((route) => route.path)).toEqual(['/keys/:page?']);
  });
});

describe('on every page', () => {
  it('starts the keys only with the flag on', async () => {
    const start = vi.fn(() => Promise.resolve());
    fakeE2EE.impl.startE2EE = start;
    startTestEngine();
    nav.me = { ...ME, flags: {} };
    const { unmount } = render(
      <LocationProvider>
        <KeysAlwaysOn />
      </LocationProvider>,
    );
    await act(() => Promise.resolve());
    expect(start).not.toHaveBeenCalled();
    unmount();
    nav.me = ME;
    render(
      <LocationProvider>
        <KeysAlwaysOn />
      </LocationProvider>,
    );
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(await screen.findByRole('complementary', { name: 'End-to-end encryption' })).toBeTruthy();
  });

  it('hands lib/e2ee the keys worker when the build serves one', async () => {
    const configure = vi.fn();
    fakeE2EE.impl.configureE2EE = configure;
    startTestEngine();
    nav.me = ME;
    nav.workers.set('keys', '/static/web/worker-keys-abc.js');
    const made: { url: string; options: WorkerOptions | undefined }[] = [];
    vi.stubGlobal(
      'Worker',
      class {
        constructor(url: string, options?: WorkerOptions) {
          made.push({ url, options });
        }
      },
    );
    render(
      <LocationProvider>
        <KeysAlwaysOn />
      </LocationProvider>,
    );
    await waitFor(() => expect(configure).toHaveBeenCalledOnce());
    const config = (configure.mock.calls[0] as unknown as [{ worker: (() => Worker) | null }])[0];
    config.worker?.();
    expect(made).toEqual([{ url: '/static/web/worker-keys-abc.js', options: { type: 'module', name: 'keys' } }]);
    nav.workers.clear();
    expect(keysWorker()).toBeNull();
    vi.unstubAllGlobals();
  });
});

describe('guards', () => {
  it('says it is not available with the flag off, and never loads lib/e2ee', () => {
    nav.me = { ...ME, flags: { e2ee: false } };
    const start = vi.fn();
    fakeE2EE.impl.startE2EE = start;
    show('setup');
    expect(screen.getByText("End-to-end encryption isn't available yet")).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
  });

  it('sends unknown pages to Profile → Security', async () => {
    history.replaceState(null, '', '/keys/nope');
    show('nope');
    await waitFor(() => expect(nav.urls).toEqual(['/profile/security']));
  });

  it("leaves the address alone once it belongs to another section (the tiled workspace's last render)", async () => {
    history.replaceState(null, '', '/admin/security');
    show('security');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nav.urls).toEqual([]);
  });

  it('waits for the first state, then offers to try again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      resetFakeE2EE('disabled');
      const start = vi.fn(() => Promise.resolve());
      fakeE2EE.impl.startE2EE = start;
      show('setup');
      await act(async () => {
        await loadE2EE();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_500);
      });
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(start).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('setup guide', () => {
  it('goes through why, unlock, kit, confirm and done', async () => {
    const setUp = vi.fn(() => {
      fakeE2EE.state.value = 'on';
      return Promise.resolve({ words: [...WORDS] });
    });
    fakeE2EE.impl.setUp = setUp;
    show('setup');

    // 1. Why: says what's lost and what the Android app can't do yet.
    const why = await screen.findByRole('heading', { name: 'Turn on end-to-end encryption', level: 1 });
    const card = why.closest('.keys-card') as HTMLElement;
    expect(card.textContent).toContain('nobody can get your encrypted things back, not even the admin');
    expect(card.textContent).toContain("The Android app can't open encrypted items until its next update; use the browser meanwhile.");
    expect(within(card).getByRole('list', { name: 'Step 1 of 5' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    // 2. Unlock: passkey recommended; a short passphrase is refused.
    await screen.findByRole('heading', { name: 'How do you want to unlock?' });
    const passkey = await screen.findByRole<HTMLInputElement>('radio', { name: /Passkey \(recommended\)/ });
    expect(passkey.checked).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: /Passphrase/ }));
    type('Passphrase', 'short');
    type('Type it again', 'short');
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('Use at least 10 characters.')).toBeTruthy();
    expect(setUp).not.toHaveBeenCalled();
    type('Passphrase', 'purple tractor Mango 41 seaside');
    type('Type it again', 'purple tractor Mango 41 seaside');
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));

    // 3. Kit: 24 numbered words; Next waits until it's kept somewhere.
    await screen.findByRole('heading', { name: 'Save your recovery kit' });
    expect(setUp).toHaveBeenCalledWith({ passphrase: 'purple tractor Mango 41 seaside' });
    const grid = screen.getByRole('list', { name: "Your recovery kit's 24 words" });
    expect(within(grid).getAllByRole('listitem').map((item) => item.textContent)).toEqual(WORDS.map((word, at) => `${at + 1}${word}`));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'I wrote the 24 words down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    // 4. Confirm: a wrong word is refused, the right one goes on.
    await screen.findByRole('heading', { name: 'Check your kit' });
    const word = askedWord(WORDS);
    type(/^Word \d+$/, 'wrong');
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(await screen.findByText(/That's not word \d+/)).toBeTruthy();
    type(/^Word \d+$/, word);
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));

    // 5. Done: this screen (its tile) becomes Profile → Security, with no way Back to the finished guide.
    await screen.findByRole('heading', { name: 'End-to-end encryption is on' });
    expect(screen.getByText('Your things are moving to end-to-end. Keep this tab open.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(nav.urls).toEqual(['/profile/security']);
    expect(nav.options).toEqual([{ tile: null, replace: true }]);
  });

  it('uses a passkey when picked, and stays on the step when it fails', async () => {
    fakeE2EE.impl.setUp = vi.fn(() => Promise.reject(Object.assign(new Error('no'), { name: 'E2EEError', code: 'passkey_cancelled' })));
    show('setup');
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await screen.findByRole('radio', { name: /Passphrase/ });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('Cancelled. Nothing changed.')).toBeTruthy();
    expect(fakeE2EE.impl.setUp).toHaveBeenCalledWith({ passkey: true });
    expect(screen.getByRole('heading', { name: 'How do you want to unlock?' })).toBeTruthy();
  });

  it('offers only a passphrase where passkeys cannot be used', async () => {
    fakeE2EE.impl.passkeyPrfSupported = () => Promise.resolve(false);
    show('setup');
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await screen.findByRole('radio', { name: /Passphrase/ });
    expect(screen.queryByRole('radio', { name: /Passkey/ })).toBeNull();
    expect(screen.getByText(/This browser can't use a passkey for this/)).toBeTruthy();
  });

  it('has no "Not now" when required', async () => {
    show('setup', { required: '1' });
    await screen.findByRole('heading', { name: 'Turn on end-to-end encryption' });
    expect(screen.getByText('Your admin asks everyone to turn this on.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
  });

  it('does not stay open once it is on: its tile goes to Profile → Security', async () => {
    resetFakeE2EE('on');
    nav.tile = 't7';
    show('setup');
    await waitFor(() => expect(nav.urls).toEqual(['/profile/security']));
    expect(nav.options).toEqual([{ tile: 't7', replace: true }]);
    expect(screen.queryByText(/already on/)).toBeNull();
  });

  it('leaves the guide in its tile when Done is pressed', async () => {
    fakeE2EE.impl.setUp = () => {
      fakeE2EE.state.value = 'on';
      return Promise.resolve({ words: [...WORDS] });
    };
    nav.tile = 't3';
    show('setup');
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await screen.findByRole('radio', { name: /Passphrase/ });
    fireEvent.click(screen.getByRole('radio', { name: /Passphrase/ }));
    type('Passphrase', 'purple tractor Mango 41 seaside');
    type('Type it again', 'purple tractor Mango 41 seaside');
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'I wrote the 24 words down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('heading', { name: 'Check your kit' });
    type(/^Word \d+$/, askedWord(WORDS));
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    // Its own setup turned the state on: no jump to Security before the kit was checked.
    expect(nav.urls).toEqual([]);
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(nav.urls).toEqual(['/profile/security']);
    expect(nav.options).toEqual([{ tile: 't3', replace: true }]);
  });

  it('still says when this device waits for approval', async () => {
    resetFakeE2EE('pending');
    show('setup');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve this device' }));
    expect(nav.urls).toEqual(['/keys/approve']);
  });

  it('emails the kit locked with a code shown only on screen', async () => {
    fakeE2EE.impl.setUp = () => Promise.resolve({ words: [...WORDS] });
    const kitBlob = vi.fn((_words: string[], code: string) => Promise.resolve(`locked-with-${code}`));
    fakeE2EE.impl.kitBlob = kitBlob;
    const server = show('setup');
    const sent = vi.fn(() => ({ sentTo: 'a***@example.com' }));
    server.route('POST', '/api/keys/kit-email', sent);
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await screen.findByRole('radio', { name: /Passphrase/ });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Email it to me locked' }));
    const panel = screen.getByRole('group', { name: 'Email the kit, locked' });
    expect(panel.textContent).toContain('Write this code down');
    const shown = within(panel).getByText(/^[2-9A-Z]{5} [2-9A-Z]{5}$/).textContent ?? '';
    const code = shown.replace(' ', '');
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{10}$/);
    fireEvent.click(within(panel).getByRole('button', { name: 'I wrote it down, send' }));
    expect(await screen.findByText('Sent to a***@example.com')).toBeTruthy();
    expect(kitBlob).toHaveBeenCalledWith(WORDS, code);
    const request = (sent.mock.calls[0] as unknown as [{ body: unknown; headers: Headers }])[0];
    expect(request.body).toEqual({ blob: `locked-with-${code}` });
    expect(request.headers.get('X-Aird-Device')).toBe('dev-this');
    // A write: it goes through lib/e2ee's emailKit, which signs it.
    expect(request.headers.get('X-Aird-Device-Sig')).toBe('fake-sig');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(false);
  });

  it('downloads the kit as a PDF and prints it', async () => {
    fakeE2EE.impl.setUp = () => Promise.resolve({ words: [...WORDS] });
    const made = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:kit');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const print = vi.fn();
    Object.defineProperty(globalThis, 'print', { configurable: true, writable: true, value: print });
    show('setup');
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await screen.findByRole('radio', { name: /Passphrase/ });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Download PDF' }));
    const blob = made.mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe('application/pdf');
    const anchor = click.mock.contexts[0] as HTMLAnchorElement;
    expect(anchor.download).toBe('aird-recovery-kit-ana.pdf');
    fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    expect(print).toHaveBeenCalledOnce();
    expect(document.querySelector('.keys-print-root')?.textContent).toContain('abandon');
    expect(document.documentElement.classList.contains('keys-printing')).toBe(true);
    globalThis.dispatchEvent(new Event('afterprint'));
    expect(document.querySelector('.keys-print-root')).toBeNull();
    expect(document.documentElement.classList.contains('keys-printing')).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(false);
  });
});

describe('a removed device', () => {
  const asked = () => {
    const request = vi.fn(() => Promise.resolve({ qr: 'aird-approve:dev-new:xyz', words: ['zoo', 'zone', 'youth', 'wrist', 'wrap', 'worth'] }));
    fakeE2EE.impl.requestApproval = request;
    return request;
  };

  it('says it was removed, and asks for no approval until it is set up again', async () => {
    resetFakeE2EE('locked', { state: 'on' });
    (await removedNote()).value = { user: 'ana', how: 'elsewhere', at: 5 };
    const request = asked();
    show('approve');
    expect(await screen.findByRole('heading', { name: 'This device was removed from your account' })).toBeTruthy();
    expect(screen.getByText(/It was removed from one of your other devices/)).toBeTruthy();
    expect(screen.getByText('Nothing was lost: your encrypted things are still in your account.')).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'Code to approve this device' })).toBeNull();
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Set this device up again' }));
    expect(await screen.findByRole('img', { name: 'Code to approve this device' })).toBeTruthy();
    expect(request).toHaveBeenCalledOnce();
    expect((await removedNote()).value).toBeNull();
  });

  it('says signing out removed it', async () => {
    resetFakeE2EE('locked', { state: 'on' });
    (await removedNote()).value = { user: 'ana', how: 'here', at: 5 };
    asked();
    show('approve');
    expect(await screen.findByText(/Signing out removed it/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(nav.urls).toEqual(['/']);
  });

  it('opens that screen by itself, once per removal, wherever the person is', async () => {
    startTestEngine();
    fakeE2EE.impl.startE2EE = () => Promise.resolve();
    const mounted = render(
      <LocationProvider>
        <KeysAlwaysOn />
      </LocationProvider>,
    );
    await act(async () => {
      await loadE2EE();
    });
    await act(() => Promise.resolve());
    expect(nav.urls).toEqual([]);
    const note = await removedNote();
    await act(() => {
      note.value = { user: 'ana', how: 'elsewhere', at: 7 };
    });
    await waitFor(() => expect(nav.urls).toEqual(['/keys/approve']));
    // The same removal again (a reload of this tab, "Later" there): not again.
    mounted.unmount();
    render(
      <LocationProvider>
        <KeysAlwaysOn />
      </LocationProvider>,
    );
    await act(() => Promise.resolve());
    await act(() => Promise.resolve());
    expect(nav.urls).toEqual(['/keys/approve']);
    await act(() => {
      note.value = { user: 'ana', how: 'elsewhere', at: 8 };
    });
    await waitFor(() => expect(nav.urls).toEqual(['/keys/approve', '/keys/approve']));
  });
});

describe('approve this device', () => {
  const pending = (unlocks: readonly string[] = ['passphrase', 'passkey', 'recovery']) =>
    resetFakeE2EE('pending', { state: 'on', unlocks: unlocks.map((kind) => ({ kind, id: kind, params: {} })) } as never);

  it('shows the code and six words, then says when another device approved it', async () => {
    pending();
    fakeE2EE.impl.requestApproval = () => Promise.resolve({ qr: 'aird-approve:dev-this:xyz', words: ['zoo', 'zone', 'youth', 'wrist', 'wrap', 'worth'] });
    show('approve');
    expect(await screen.findByRole('img', { name: 'Code to approve this device' })).toBeTruthy();
    expect(screen.getByLabelText('The six words: zoo zone youth wrist wrap worth')).toBeTruthy();
    expect(screen.getByText('Waiting for approval…')).toBeTruthy();
    await act(() => {
      fakeE2EE.state.value = 'on';
    });
    expect(await screen.findByRole('heading', { name: 'This device is approved' })).toBeTruthy();
  });

  it('unlocks with the passphrase, and says when it is wrong', async () => {
    pending();
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
    const unlock = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'E2EEError', code: 'wrong_secret' }))
      .mockImplementationOnce(() => {
        fakeE2EE.state.value = 'on';
        return Promise.resolve();
      });
    fakeE2EE.impl.unlockWithPassphrase = unlock;
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: 'Use my passphrase' }));
    expect(screen.getByRole('button', { name: 'Use my passphrase' }).getAttribute('aria-pressed')).toBe('true');
    type('Your passphrase', 'not it at all');
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByText("That passphrase didn't work. Check it and try again.")).toBeTruthy();
    type('Your passphrase', 'purple tractor Mango 41 seaside');
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(await screen.findByRole('heading', { name: 'This device is approved' })).toBeTruthy();
    expect(unlock).toHaveBeenLastCalledWith('purple tractor Mango 41 seaside');
  });

  it('unlocks with the passkey', async () => {
    pending();
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
    const unlock = vi.fn(() => Promise.resolve());
    fakeE2EE.impl.unlockWithPasskey = unlock;
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: 'Use my passkey' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unlock with passkey' }));
    await waitFor(() => expect(unlock).toHaveBeenCalledOnce());
  });

  it('offers only the ways this account has', async () => {
    pending(['recovery']);
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
    show('approve');
    expect(await screen.findByRole('button', { name: 'Use my recovery kit' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use my passphrase' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use my passkey' })).toBeNull();
  });

  it('checks the kit words as they are typed', async () => {
    pending();
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
    const unlock = vi.fn(() => Promise.resolve());
    fakeE2EE.impl.unlockWithKit = unlock;
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: 'Use my recovery kit' }));
    const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Unlock' });
    type('Your 24 words', 'abandon abilty');
    expect(await screen.findByText('Word 2, “abilty”, isn\'t a kit word. Check its spelling.')).toBeTruthy();
    type('Your 24 words', 'abandon ability able');
    expect(await screen.findByText('3 of 24 words')).toBeTruthy();
    type('Your 24 words', 'abandon '.repeat(24));
    expect(await screen.findByText("These words don't fit together. Check each one against your kit.")).toBeTruthy();
    expect(button().disabled).toBe(true);
    type('Your 24 words', ZERO_KIT.toUpperCase());
    expect(await screen.findByText('All 24 words look right.')).toBeTruthy();
    fireEvent.click(button());
    await waitFor(() => expect(unlock).toHaveBeenCalledWith(ZERO_KIT));
  });

  it('opens the emailed kit with its code', async () => {
    pending(['recovery']);
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
    fakeE2EE.impl.openKitBlob = vi.fn(() => Promise.resolve(ZERO_KIT.split(' ')));
    const unlock = vi.fn(() => Promise.resolve());
    fakeE2EE.impl.unlockWithKit = unlock;
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: 'Use my recovery kit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use the emailed kit' }));
    type('The kit from the email', 'e2ekit1.locked');
    type('The 10-character code you wrote down', 'ABCDE FGHJK');
    fireEvent.click(screen.getByRole('button', { name: 'Open the kit' }));
    await waitFor(() => expect(fakeE2EE.impl.openKitBlob).toHaveBeenCalledWith('e2ekit1.locked', 'ABCDEFGHJK'));
  });

  it('starts over only after typing RESET, then shows the new kit', async () => {
    pending();
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
    const reset = vi.fn(() => {
      fakeE2EE.state.value = 'on';
      return Promise.resolve({ words: [...WORDS] });
    });
    fakeE2EE.impl.resetAccount = reset;
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: 'Start over (your old encrypted things can\'t be opened)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Start over?' });
    expect(dialog.textContent).toContain("They can't help");
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Start over' });
    expect(confirm.disabled).toBe(true);
    fireEvent.input(within(dialog).getByLabelText('Type RESET to start over'), { target: { value: 'reset' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.input(within(dialog).getByLabelText('Type RESET to start over'), { target: { value: 'RESET' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await screen.findByRole('heading', { name: 'Save your recovery kit' });
    expect(reset).toHaveBeenCalledOnce();
    expect(screen.getByText('You have new keys. Save your new recovery kit now.')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'I wrote the 24 words down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('heading', { name: 'Check your kit' });
    type(/^Word \d+$/, askedWord(WORDS));
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(await screen.findByRole('heading', { name: "You've started over" })).toBeTruthy();
  });

  it('asks for a fresh sign-in when the server wants one, and comes back here after it', async () => {
    pending();
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
    fakeE2EE.impl.resetAccount = () => Promise.reject(Object.assign(new Error('fresh_sign_in'), { code: 'conflict', status: 403 }));
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: "Start over (your old encrypted things can't be opened)" }));
    const dialog = await screen.findByRole('dialog', { name: 'Start over?' });
    fireEvent.input(within(dialog).getByLabelText('Type RESET to start over'), { target: { value: 'RESET' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start over' }));
    expect(await within(dialog).findByText(/For your safety, sign in again to start over/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(nav.signedOut).toBe(1));
    expect(takeReturn()).toBe('/keys/approve');
    expect(takeReturn()).toBeNull();
  });

  it('"Later" goes back', async () => {
    pending();
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
    const back = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    history.pushState(null, '', '/files');
    history.pushState(null, '', '/keys/approve');
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: 'Later' }));
    expect(back.mock.calls.length + nav.urls.length).toBe(1);
  });

  it('when off, points to turning it on', async () => {
    resetFakeE2EE('off');
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
    expect(nav.urls).toEqual(['/keys/setup']);
  });
});

describe('new recovery kit', () => {
  it('makes one, shows it and checks a word', async () => {
    resetFakeE2EE('on');
    const make = vi.fn(() => Promise.resolve({ words: [...WORDS] }));
    fakeE2EE.impl.newRecoveryKit = make;
    show('kit');
    expect((await screen.findByRole('heading', { name: 'Make a new recovery kit' })).closest('.keys-card')?.textContent).toContain('Your old kit stops working');
    fireEvent.click(screen.getByRole('button', { name: 'Make a new kit' }));
    await screen.findByRole('heading', { name: 'Save your recovery kit' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'I wrote the 24 words down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    type(/^Word \d+$/, askedWord(WORDS));
    fireEvent.click(await screen.findByRole('button', { name: 'Check' }));
    expect(await screen.findByRole('heading', { name: 'Your new recovery kit is ready' })).toBeTruthy();
  });

  it('needs this device approved first', async () => {
    resetFakeE2EE('pending');
    show('kit');
    expect(await screen.findByText('Approve this device first.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Make a new kit' }).disabled).toBe(true);
  });
});
