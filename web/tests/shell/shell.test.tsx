// The shell: which sections run here, the frame, the command bar, settings,
// themes and browser storage.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useEffect } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionDef } from '@contracts/actions';
import type { SearchProvider } from '@contracts/search';
import type { SectionManifest } from '@contracts/section';
import type { Me } from '@contracts/wire.generated';
import { stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { readCookie, readRaw, readStored, removeStored, writeRaw, writeStored } from '@lib/storage';
import { closeCommandBar, matchScore, openCommandBar } from '@shell/command-bar';
import { App } from '@shell/main';
import { getSetting, loadSettings, registerSettings, setSetting } from '@shell/settings';
import { bindRouter, boot, linkTarget, loadMe, manifests, mayUse, me, movedTo, navigate, readBoot, routerScope, setBadge, usableSection } from '@shell/state';

const view = (name: string) => () => Promise.resolve({ default: () => <p>{name} screen</p> });

const provider: SearchProvider = {
  id: 'mail.search',
  section: 'mail',
  label: 'shelltest.searchLabel',
  search: (_query, text) => Promise.resolve(text.includes('plan') ? [{ ref: { kind: 'mail.thread', id: 't1', url: '/mail/t1' }, title: 'Quarterly plan' }] : []),
};

const archive = vi.fn(() => Promise.resolve());
const ARCHIVE: ActionDef = { id: 'mail.archive', label: 'shelltest.archive', shortcut: 'e', when: (ctx) => ctx.section === 'mail', run: archive };

// Fake sections. Their titles use a namespace no real section has, so the test
// reads the same however many real sections (and catalogs) the build holds.
const MAIL: SectionManifest = {
  id: 'mail',
  title: 'shelltest.mail',
  icon: 'mail',
  plugin: 'mail',
  nav: { order: 10, path: '/mail', badge: 'mail' },
  routes: [
    { path: '/mail', load: view('Mail') },
    { path: '/mail/:id', load: view('Thread') },
  ],
  legacyUrls: [{ match: /^\/webmail\/?(?:[?#].*)?$/, to: () => '/mail' }],
  search: () => Promise.resolve(provider),
  actions: () => Promise.resolve([ARCHIVE]),
};
const CHAT: SectionManifest = { id: 'chat', title: 'shelltest.chat', icon: 'message', plugin: 'chat', nav: { order: 5, path: '/chat' }, routes: [{ path: '/chat', load: view('Chat') }] };
const FILES: SectionManifest = { id: 'files', title: 'shelltest.files', icon: 'folder', plugin: null, nav: { order: 20, path: '/files' }, routes: [{ path: '/files/*', load: view('Files') }] };
const SECRET: SectionManifest = { id: 'secret', title: 'shelltest.secret', icon: 'lock', plugin: 'secret', nav: { order: 30, path: '/secret' }, routes: [{ path: '/secret', load: view('Secret') }] };

const ME: Me = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: { mail: true, chat: true, secret: false },
  flags: {},
  mail: { primary: 'ana@example.com', shared: [] },
  uiNext: { mail: 1, files: 1, chat: 0 },
  build: 'test',
};

beforeEach(() => {
  manifests.value = [MAIL, CHAT, FILES, SECRET];
  me.value = ME;
  history.replaceState(null, '', '/mail');
});

afterEach(() => {
  stopEngine();
  closeCommandBar();
  toasts.value = [];
  archive.mockClear();
});

describe('sections', () => {
  it('routes only sections that run here, and follows old URLs', () => {
    const scope = routerScope.value;
    expect(scope.test('/mail/123')).toBe(true);
    expect(scope.test('/files/a/b')).toBe(true);
    expect(scope.test('/chat')).toBe(false); // switched off: the old page
    expect(scope.test('/secret')).toBe(false); // not allowed
    expect(scope.test('/mailbox')).toBe(false);
    expect(movedTo('/webmail')).toBe('/mail');
    expect(movedTo('/webmail/#inbox')).toBe('/mail');
    expect(movedTo('/mail')).toBeNull();
  });

  it('leaves out a section whose feature flag is off, as one whose plugin is', () => {
    const SEARCH: SectionManifest = { id: 'search', title: 'shelltest.search', icon: 'search', plugin: null, flag: 'super_search', nav: { order: 40, path: '/search' }, routes: [{ path: '/search', load: view('Search') }] };
    expect(mayUse(SEARCH, null)).toBe(true); // unknown until /api/me answers
    expect(mayUse(SEARCH, { ...ME, flags: {} })).toBe(true);
    expect(mayUse(SEARCH, { ...ME, flags: { super_search: true } })).toBe(true);
    expect(mayUse(SEARCH, { ...ME, flags: { super_search: false } })).toBe(false);
    expect(mayUse({ ...SEARCH, plugin: 'secret' }, { ...ME, flags: { super_search: true } })).toBe(false);

    manifests.value = [MAIL, CHAT, FILES, SECRET, SEARCH];
    me.value = { ...ME, flags: { super_search: false }, uiNext: { ...ME.uiNext, search: 1 } };
    expect(routerScope.value.test('/search')).toBe(false);
    me.value = { ...ME, flags: { super_search: true }, uiNext: { ...ME.uiNext, search: 1 } };
    expect(routerScope.value.test('/search')).toBe(true);
  });

  it('navigates inside the app only to pages it shows', () => {
    const route = vi.fn();
    bindRouter(route);
    navigate('/files/docs?x=1');
    expect(route).toHaveBeenCalledWith('/files/docs?x=1', undefined);
    bindRouter(null);
  });
});

describe('routing', () => {
  let mounts = 0;
  function Counted() {
    useEffect(() => {
      mounts += 1;
    }, []);
    return <p>Counted screen</p>;
  }
  const counted = () => Promise.resolve({ default: Counted });

  it('keeps the screen on show when the app draws again (as when /api/me arrives)', async () => {
    mounts = 0;
    manifests.value = [{ ...MAIL, routes: [{ path: '/mail', load: counted }] }, CHAT, FILES, SECRET];
    startTestEngine();
    render(<App />);
    await screen.findByText('Counted screen');
    act(() => {
      manifests.value = [...manifests.value];
    });
    act(() => navigate('/mail?view=starred'));
    await waitFor(() => expect(globalThis.location.search).toBe('?view=starred'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.getByText('Counted screen')).toBeTruthy();
    expect(mounts).toBe(1);
  });

  it('adds one history entry per link, also for links that navigate themselves', async () => {
    startTestEngine();
    render(<App />);
    await screen.findByText('Mail screen');
    const push = vi.spyOn(history, 'pushState');
    const own = document.createElement('a');
    own.href = '/mail/t1';
    own.textContent = 'Own';
    own.addEventListener('click', (event) => {
      event.preventDefault();
      navigate('/mail/t1');
    });
    const plain = document.createElement('a');
    plain.setAttribute('href', '?view=starred');
    plain.textContent = 'Plain';
    document.body.append(own, plain);
    try {
      fireEvent.click(own);
      await screen.findByText('Thread screen');
      expect(push).toHaveBeenCalledTimes(1);
      // A relative link to a page the app shows also stays in the app.
      fireEvent.click(plain);
      await waitFor(() => expect(globalThis.location.search).toBe('?view=starred'));
      expect(globalThis.location.pathname).toBe('/mail/t1');
      expect(push).toHaveBeenCalledTimes(2);
    } finally {
      own.remove();
      plain.remove();
    }
  });

  it('leaves the browser the links that are not for the app', () => {
    const target = (attrs: Record<string, string>, init: MouseEventInit = {}) => {
      const link = document.createElement('a');
      for (const [name, value] of Object.entries(attrs)) link.setAttribute(name, value);
      let found: string | null = 'unset';
      // Capture runs first: read the answer, then stop the browser going anywhere.
      const spy = (event: MouseEvent) => {
        found = linkTarget(event);
        event.preventDefault();
      };
      globalThis.addEventListener('click', spy, { capture: true });
      document.body.append(link);
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
      globalThis.removeEventListener('click', spy, { capture: true });
      link.remove();
      return found;
    };
    expect(target({ href: '/mail/t1' })).toBe('/mail/t1');
    expect(target({ href: '?view=all' })).toBe('/mail?view=all');
    expect(target({ href: '/mail/t1', target: '_blank' })).toBeNull();
    expect(target({ href: '/mail/t1', download: '' })).toBeNull();
    expect(target({ href: '/mail/t1' }, { ctrlKey: true })).toBeNull();
    expect(target({ href: '/mail/t1' }, { button: 1 })).toBeNull();
    expect(target({ href: 'https://example.com/mail' })).toBeNull();
    expect(target({ href: '/chat' })).toBeNull(); // switched off: the old page
    expect(target({ href: '#top' })).toBeNull();
    expect(target({})).toBeNull();
  });

  it('shows the sections the server named, before /api/me loads', () => {
    expect(readBoot(document.createElement('div')).scope).toEqual([]);
    const page = document.createElement('div');
    page.dataset.scope = 'next,mail';
    expect(readBoot(page).scope).toEqual(['next', 'mail']);
    me.value = null;
    const before = boot.value;
    boot.value = { ...before, scope: ['next', 'mail'] };
    const route = vi.fn();
    try {
      expect(routerScope.value.test('/mail/1')).toBe(true);
      expect(routerScope.value.test('/files/a')).toBe(false);
      bindRouter(route);
      navigate('/mail?view=starred');
      expect(route).toHaveBeenCalledWith('/mail?view=starred', undefined);
    } finally {
      bindRouter(null);
      boot.value = before;
    }
  });
});

describe('frame', () => {
  it('shows the sections this person may use, the current one, and unread badges', async () => {
    startTestEngine();
    render(<App />);
    expect(await screen.findByText('Mail screen')).toBeTruthy();
    const nav = screen.getByRole('navigation', { name: 'Sections' });
    const links = [...nav.querySelectorAll('a')].map((link) => link.getAttribute('href'));
    expect(links).toEqual(['/chat', '/mail', '/files']);
    expect(screen.getByRole('link', { name: 'shelltest.mail' }).getAttribute('aria-current')).toBe('page');
    act(() => setBadge('mail', 3));
    // The visible text must sit inside the spoken name (axe: label-content-name-mismatch).
    expect(screen.getByRole('link', { name: 'shelltest.mail, 3' }).textContent).toBe('shelltest.mail 3');
    act(() => setBadge('mail', 120));
    expect(screen.getByRole('link', { name: 'shelltest.mail, 99+' }).textContent).toBe('shelltest.mail 99+');
  });

  it('changes the theme from the account menu', async () => {
    startTestEngine();
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Account' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Theme/ }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Dracula' }));
    expect(document.documentElement.dataset.theme).toBe('dracula');
    expect(readCookie('aird_theme')).toBe('dracula');
  });
});

describe('command bar', () => {
  it('ranks matches by where the words start', () => {
    expect(matchScore('Archive', 'arch')).toBeGreaterThan(matchScore('Search archive', 'arch'));
    expect(matchScore('Go to Mail', 'mail go')).toBeGreaterThan(0);
    expect(matchScore('Archive', 'zzz')).toBe(0);
  });

  it('runs actions, goes places and opens search hits', async () => {
    startTestEngine();
    render(<App />);
    await screen.findByText('Mail screen');
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    const box = await screen.findByRole('combobox', { name: 'Search and commands' });
    expect(await screen.findByRole('option', { name: /shelltest\.archive/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Go to shelltest.files' })).toBeTruthy();

    fireEvent.input(box, { target: { value: 'arch' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(archive).toHaveBeenCalledOnce());

    act(() => openCommandBar());
    const again = await screen.findByRole('combobox', { name: 'Search and commands' });
    fireEvent.input(again, { target: { value: 'plan' } });
    fireEvent.click(await screen.findByRole('option', { name: 'Quarterly plan' }));
    await waitFor(() => expect(globalThis.location.pathname).toBe('/mail/t1'));
    expect(await screen.findByText('Thread screen')).toBeTruthy();
  });

  it('runs action shortcuts outside text fields', async () => {
    startTestEngine();
    render(<App />);
    await screen.findByText('Mail screen');
    // Actions load with the command bar (or the section); make sure they are in.
    act(() => openCommandBar());
    await screen.findByRole('option', { name: /shelltest\.archive/ });
    act(() => closeCommandBar());
    await waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());
    fireEvent.keyDown(document.body, { key: 'e' });
    await waitFor(() => expect(archive).toHaveBeenCalledOnce());
  });
});

describe('settings', () => {
  it('keeps device settings here and saves account settings with their version', async () => {
    const { engine, server } = startTestEngine();
    registerSettings([
      { key: 'mail.density', default: 'comfy', scope: 'device' },
      { key: 'mail.signature', default: '', scope: 'account' },
    ]);
    expect(getSetting('mail.density')).toBe('comfy');
    await setSetting('mail.density', 'compact');
    expect(getSetting('mail.density')).toBe('compact');
    expect(readStored('setting.mail.density')).toBe('compact');

    const puts: unknown[] = [];
    server.route('GET', '/api/settings', () => ({ items: [{ key: 'mail.signature', value: 'Hi', version: 2, updatedAt: '2026-12-09T00:00:00Z' }] }));
    server.route('PUT', '/api/settings/mail.signature', ({ body }) => {
      puts.push(body);
      return { key: 'mail.signature', value: (body as { value: unknown }).value, version: 3, updatedAt: '2026-12-09T00:00:01Z' };
    });
    await loadSettings(engine.http);
    expect(getSetting('mail.signature')).toBe('Hi');
    await setSetting('mail.signature', 'Bye');
    expect(puts).toEqual([{ value: 'Bye', version: 2 }]);
    expect(getSetting('mail.signature')).toBe('Bye');

    server.failNext({ status: 500, body: { error: 'internal' } });
    await setSetting('mail.signature', 'Lost');
    expect(getSetting('mail.signature')).toBe('Bye');
    expect(toasts.value).toEqual([expect.objectContaining({ tone: 'error' })]);
  });
});

describe('new look', () => {
  it('switches a section and keeps /api/me in step, with undo', async () => {
    const { server } = startTestEngine();
    const row = (id: string, mode: 0 | 1, own: 0 | 1 | null, maySwitch: boolean) => ({ id, mode, own, default: 0, optIn: maySwitch, maySwitch, mayUse: true });
    let chat = row('chat', 0, null, true);
    const puts: unknown[] = [];
    server.route('GET', '/api/ui-next', () => ({ sections: [chat, row('mail', 1, 1, false)], isAdmin: false }));
    server.route('PUT', '/api/ui-next/chat', ({ body }) => {
      puts.push(body);
      const mode = (body as { mode: 0 | 1 | null }).mode;
      chat = row('chat', mode ?? 0, mode, true);
      return { sections: [chat, row('mail', 1, 1, false)], isAdmin: false };
    });
    history.replaceState(null, '', '/next');
    render(<App />);
    const chatSwitch = await screen.findByRole('switch', { name: /shelltest\.chat/ });
    expect(screen.getByRole('switch', { name: /shelltest\.mail/ })).toHaveProperty('disabled', true);
    expect(routerScope.value.test('/chat')).toBe(false);
    fireEvent.click(chatSwitch);
    await waitFor(() => expect(me.value?.uiNext.chat).toBe(1));
    expect(puts).toEqual([{ mode: 1 }]);
    expect(routerScope.value.test('/chat')).toBe(true);
    const undo = toasts.value.at(-1)?.undo;
    expect(undo).toBeTypeOf('function');
    await act(async () => {
      await undo?.();
    });
    expect(puts).toEqual([{ mode: 1 }, { mode: null }]);
    await waitFor(() => expect(me.value?.uiNext.chat).toBe(0));
  });
});

describe('storage', () => {
  it('reads and writes JSON under its prefix, raw keys as they are, and cookies', () => {
    expect(writeStored('x', { a: 1 })).toBe(true);
    expect(readStored('x')).toEqual({ a: 1 });
    expect(readRaw('aird.next.x')).toBe('{"a":1}');
    removeStored('x');
    expect(readStored('x')).toBeUndefined();
    writeRaw('aird.chat.sound', 'off');
    expect(readRaw('aird.chat.sound')).toBe('off');
    writeRaw('aird.chat.sound', null);
    expect(readRaw('aird.chat.sound')).toBeNull();
    writeStored('s', 1, 'session');
    expect(readStored('s', 'session')).toBe(1);
  });
});

describe("other sections' actions", () => {
  it('come only from sections the person may use', async () => {
    await expect(usableSection('mail')).resolves.toBe(MAIL);
    await expect(usableSection('files')).resolves.toBe(FILES);
    // Its plugin is off for ana.
    await expect(usableSection('secret')).resolves.toBeUndefined();
    await expect(usableSection('nope')).resolves.toBeUndefined();
  });

  it('wait for /api/me to say which plugins the person has', async () => {
    me.value = null;
    let answer: ((who: Me) => void) | null = null;
    const http = { get: () => new Promise<Me>((resolve) => (answer = resolve)) } as unknown as Parameters<typeof loadMe>[0];
    const loaded = loadMe(http);
    const secret = usableSection('secret');
    answer!(ME);
    await loaded;
    await expect(secret).resolves.toBeUndefined();
    expect(me.value).toBe(ME);
  });
});
