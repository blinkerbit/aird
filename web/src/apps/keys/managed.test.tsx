// Managed accounts (docs/e2ee-admin-recovery.md §7) against a fake lib/e2ee:
// the setup guide reads the neutral lead and drops "nobody can get it back";
// the kit's PDF and printout drop "not even the admin"; Start over is hidden,
// and a 409 `managed` reads calmly; the admin lock is never offered as a way
// in; the badge's "on" words are neutral. Also the site's admin recovery kit
// guide at /keys/admin-key.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { describeStatus } from '@kit/e2ee';
import { DialogHost } from '@kit/dialog';
import { forgetE2EE } from '@kit/e2ee/lib';
import { fakeE2EE, resetFakeE2EE } from '@kit/e2ee/testing';
import { toasts, Toaster } from '@kit/toast';
import { configureE2EE, resetE2EEConfig } from '@lib/e2ee/config';
import type * as ShellApi from '@shell';
import KeysScreen from './KeysScreen';
import { adminKitFacts, kitFacts, kitFileName, kitWords, pdfInput } from './kit';
import { personalUnlocks, refusalCode } from './managed';
import { kitPdf } from './pdf';

const extra = vi.hoisted(() => ({ createAdminKey: null as null | (() => Promise<unknown>) }));
vi.mock('@lib/e2ee', async () => {
  const { fakeE2EEModule } = await import('@kit/e2ee/testing');
  return {
    ...fakeE2EEModule,
    createAdminKey: () => (extra.createAdminKey ? extra.createAdminKey() : Promise.reject(new Error('not faked'))),
  };
});

const nav = vi.hoisted(() => ({ urls: [] as string[], me: null as Me | null }));
vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  return {
    ...real,
    useMe: () => nav.me,
    navigate: (url: string) => {
      nav.urls.push(url);
    },
    useTile: () => null,
  };
});

const WORDS = [
  'abandon', 'ability', 'able', 'about', 'above', 'absent', 'absorb', 'abstract', 'absurd', 'abuse', 'access', 'accident',
  'account', 'accuse', 'achieve', 'acid', 'acoustic', 'acquire', 'across', 'act', 'action', 'actor', 'actress', 'actual',
];
const NO_BACK_DOOR = 'nobody can get your encrypted things back, not even the admin';
const NOT_EVEN_ADMIN = 'not even the admin';

const ME = (managed: boolean, isAdmin = false): Me => ({
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin },
  plugins: {},
  flags: { e2ee: true, ...(managed ? { e2eeManaged: true } : {}) },
  mail: { primary: 'ana@example.com', shared: [] },
  build: 'test',
});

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

function type(label: string | RegExp, value: string) {
  fireEvent.input(screen.getByLabelText(label, { selector: 'input, textarea' }), { target: { value } });
}

function askedWord(words: readonly string[]): string {
  const n = Number(/word number (\d+)/.exec(screen.getByRole('heading', { name: 'Check your kit' }).closest('.keys-card')?.textContent ?? '')?.[1]);
  return words[n - 1] ?? '';
}

beforeEach(() => {
  forgetE2EE();
  resetFakeE2EE('off');
  nav.me = ME(false);
  nav.urls = [];
  extra.createAdminKey = null;
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  stopEngine();
  toasts.value = [];
  resetE2EEConfig();
});

describe('the setup guide', () => {
  it('reads neutral words and drops the "no back door" warning for a managed account', async () => {
    nav.me = ME(true);
    show('setup');
    const card = (await screen.findByRole('heading', { name: 'Turn on end-to-end encryption', level: 1 })).closest('.keys-card') as HTMLElement;
    expect(card.textContent).toContain("Your chats, lists, polls and files get locked on your devices before they're sent, so the server can't read them.");
    expect(card.textContent).not.toContain('Only you and the people you share them with');
    expect(card.textContent).not.toContain(NO_BACK_DOOR);
  });

  it('also follows /api/keys/me managed', async () => {
    resetFakeE2EE('off', { state: 'off', managed: true });
    show('setup');
    const card = (await screen.findByRole('heading', { name: 'Turn on end-to-end encryption', level: 1 })).closest('.keys-card') as HTMLElement;
    expect(card.textContent).not.toContain(NO_BACK_DOOR);
  });

  it('keeps both for everyone else', async () => {
    show('setup');
    const card = (await screen.findByRole('heading', { name: 'Turn on end-to-end encryption', level: 1 })).closest('.keys-card') as HTMLElement;
    expect(card.textContent).toContain('Only you and the people you share them with can open them.');
    expect(card.textContent).toContain(NO_BACK_DOOR);
  });

  it("prints a managed account's kit without \"not even the admin\"", async () => {
    nav.me = ME(true);
    fakeE2EE.impl.setUp = () => Promise.resolve({ words: [...WORDS] });
    const print = vi.fn();
    Object.defineProperty(globalThis, 'print', { configurable: true, writable: true, value: print });
    show('setup');
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await screen.findByRole('radio', { name: /Passphrase/ });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Print' }));
    const sheet = document.querySelector('.keys-print-root')?.textContent ?? '';
    expect(sheet).toContain('abandon');
    expect(sheet).toContain('Keep it on paper or offline');
    expect(sheet).not.toContain(NOT_EVEN_ADMIN);
    globalThis.dispatchEvent(new Event('afterprint'));
  });
});

describe('the kit PDF', () => {
  const made = new Date(Date.UTC(2026, 11, 21, 9, 30));
  const text = (bytes: Uint8Array) => String.fromCodePoint(...bytes);

  it('has four "how" lines for a personal kit and three for a managed one', () => {
    expect(kitWords(kitFacts('ana', made)).how).toHaveLength(4);
    const managed = kitWords(kitFacts('ana', made, true));
    expect(managed.how).toHaveLength(3);
    expect(managed.how.join(' ')).not.toContain(NOT_EVEN_ADMIN);
    expect(text(kitPdf(pdfInput(WORDS, kitFacts('ana', made))))).toContain(NOT_EVEN_ADMIN);
    expect(text(kitPdf(pdfInput(WORDS, kitFacts('ana', made, true))))).not.toContain(NOT_EVEN_ADMIN);
  });

  it('makes the admin recovery kit: its title, the key id instead of a username, its own file name', () => {
    const facts = adminKitFacts('AbCdEfGhIjKlMnOpQrStUv', made);
    expect(facts.user).toBe('AbCd EfGh IjKl MnOp QrSt Uv');
    const words = kitWords(facts);
    expect(words).toMatchObject({ title: 'Admin recovery kit', user: 'Key' });
    expect(words.how.join(' ')).toContain('Recover an account');
    const pdf = text(kitPdf(pdfInput(WORDS, facts)));
    expect(pdf).toContain('(Admin recovery kit)');
    expect(pdf).toContain('(AbCd EfGh IjKl MnOp QrSt Uv)');
    expect(pdf).not.toContain('(Username)');
    expect(kitFileName({ ...facts, site: 'example.net' })).toBe('aird-admin-recovery-kit-example.net.pdf');
    expect(kitFileName(kitFacts('ana', made))).toBe('aird-recovery-kit-ana.pdf');
  });
});

describe('approving this device', () => {
  const pending = (me: Record<string, unknown> = {}) => {
    resetFakeE2EE('pending', { state: 'on', unlocks: ['passphrase', 'recovery', 'admin'].map((kind) => ({ kind, id: kind, params: {} })), ...me } as never);
    fakeE2EE.impl.requestApproval = () => new Promise(() => undefined);
  };

  it('hides Start over for a managed account', async () => {
    pending({ managed: true });
    show('approve');
    expect(await screen.findByRole('button', { name: 'Use my recovery kit' })).toBeTruthy();
    expect(screen.queryByText('Lost everything?')).toBeNull();
    expect(screen.queryByRole('button', { name: /Start over/ })).toBeNull();
  });

  it('never offers the admin lock as a way in', async () => {
    pending();
    show('approve');
    const ways = await screen.findByRole('group', { name: 'Or approve it here' });
    expect(within(ways).getAllByRole('button').map((button) => button.textContent)).toEqual(['Use my passphrase', 'Use my recovery kit']);
    expect(personalUnlocks([{ kind: 'recovery' }, { kind: 'admin' }, { kind: 'passkey' }])?.map((unlock) => unlock.kind)).toEqual(['recovery', 'passkey']);
  });

  it('says calmly when the server refuses to start over (409 managed)', async () => {
    pending();
    fakeE2EE.impl.resetAccount = () => Promise.reject(Object.assign(new Error('managed'), { name: 'EngineError', code: 'conflict', status: 409 }));
    show('approve');
    fireEvent.click(await screen.findByRole('button', { name: "Start over (your old encrypted things can't be opened)" }));
    const dialog = await screen.findByRole('dialog', { name: 'Start over?' });
    expect(dialog.textContent).toContain("They can't help");
    fireEvent.input(within(dialog).getByLabelText('Type RESET to start over'), { target: { value: 'RESET' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start over' }));
    expect(await within(dialog).findByText("Starting over isn't available for this account. Try your other devices, your passkey, your passphrase or your recovery kit.")).toBeTruthy();
    expect(refusalCode(Object.assign(new Error('x'), { name: 'E2EEError', code: 'kit_wrong' }))).toBe('kit_wrong');
  });
});

describe('the badge', () => {
  it('says nothing about "only the people here" for a managed account', () => {
    const on = { e2e: true, ready: true, waiting: [], epoch: 1 };
    expect(describeStatus(on, false).detail).toBe('Only the people here can read this. Not even the server can.');
    configureE2EE({ flags: { e2ee: true, e2eeManaged: true } });
    expect(describeStatus(on, false).detail).toBe("This is end-to-end encrypted: the server can't read it.");
    expect(describeStatus(on, false, undefined, false).detail).toBe('Only the people here can read this. Not even the server can.');
  });
});

describe('the admin recovery kit', () => {
  const KEY_ID = 'AbCdEfGhIjKlMnOpQrStUv';
  const making = (save: () => Promise<void> = () => Promise.resolve()) => {
    const saved = vi.fn(save);
    const create = vi.fn(() => Promise.resolve({ words: [...WORDS], id: KEY_ID, kitText: 'Aird admin recovery kit', save: saved }));
    extra.createAdminKey = create;
    return { create, saved };
  };

  it('makes the kit, keeps it, checks a word and saves the key', async () => {
    nav.me = ME(false, true);
    resetFakeE2EE('on');
    const { create, saved } = making();
    const made = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:kit');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    show('admin-key');
    const intro = (await screen.findByRole('heading', { name: 'Create the admin recovery kit' })).closest('.keys-card') as HTMLElement;
    expect(intro.textContent).toContain('whoever holds it can recover every managed account');
    fireEvent.click(screen.getByRole('button', { name: 'Make the kit' }));
    await screen.findByRole('heading', { name: 'Save the admin recovery kit' });
    expect(create).toHaveBeenCalledOnce();
    // No locked email for the admin kit.
    expect(screen.queryByRole('button', { name: 'Email it to me locked' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
    expect((made.mock.calls[0]?.[0] as Blob).type).toBe('application/pdf');
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toMatch(/^aird-admin-recovery-kit-.*\.pdf$/);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('heading', { name: 'Check your kit' });
    type(/^Word \d+$/, askedWord(WORDS));
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    await screen.findByRole('heading', { name: 'Save the key' });
    expect(saved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save the key' }));
    expect(await screen.findByRole('heading', { name: 'The admin recovery key is saved' })).toBeTruthy();
    expect(saved).toHaveBeenCalledOnce();
    expect(screen.getByText(/Key AbCd EfGh IjKl MnOp QrSt Uv\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Admin' }));
    expect(nav.urls).toEqual(['/admin/security']);
    made.mockRestore();
    click.mockRestore();
  });

  it('says why saving failed, and stays on the step', async () => {
    nav.me = ME(false, true);
    resetFakeE2EE('on');
    making(() => Promise.reject(Object.assign(new Error('not_on'), { name: 'EngineError', status: 409 })));
    show('admin-key', { new: '1' });
    expect(await screen.findByRole('heading', { name: 'Make a new admin recovery key' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make the kit' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'I wrote the 24 words down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('heading', { name: 'Check your kit' });
    type(/^Word \d+$/, askedWord(WORDS));
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save the key' }));
    expect(await screen.findByText('Turn on end-to-end encryption for your own account first.')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Save the key' })).toBeTruthy();
  });

  it("needs the admin's own encryption on here", async () => {
    nav.me = ME(false, true);
    resetFakeE2EE('pending');
    const { create } = making();
    show('admin-key');
    expect(await screen.findByText(/First turn on end-to-end encryption for your own account/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Make the kit' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Go to Security' }));
    expect(nav.urls).toEqual(['/profile/security']);
    expect(create).not.toHaveBeenCalled();
  });

  it('is for admins only', async () => {
    resetFakeE2EE('on');
    show('admin-key');
    expect(await screen.findByText('Only admins can make the admin recovery kit.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make the kit' })).toBeNull();
  });

  it('asks before leaving while the words are on screen', async () => {
    nav.me = ME(false, true);
    resetFakeE2EE('on');
    making();
    show('admin-key');
    fireEvent.click(await screen.findByRole('button', { name: 'Make the kit' }));
    await screen.findByRole('heading', { name: 'Save the admin recovery kit' });
    expect(screen.getAllByText('abandon').length).toBeGreaterThan(0);
    await waitFor(() => {
      const leaving = new Event('beforeunload', { cancelable: true });
      globalThis.dispatchEvent(leaving);
      expect(leaving.defaultPrevented).toBe(true);
    });
  });
});
