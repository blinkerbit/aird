// The service worker's parts for the new web app: its hashed files, the one
// cached copy of its page, its caches across updates, and PushPayloadV2
// notifications with buttons.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = globalThis.location.origin;

class FakeCache {
  constructor() {
    this.store = new Map();
  }

  key(request) {
    return new URL(typeof request === 'string' ? request : request.url, ORIGIN).href;
  }

  async match(request) {
    return this.store.get(this.key(request))?.clone();
  }

  async put(request, response) {
    this.store.set(this.key(request), response);
  }

  async delete(request) {
    return this.store.delete(this.key(request));
  }

  async keys() {
    return [...this.store.keys()].map((url) => ({ url }));
  }
}

class FakeCaches {
  constructor() {
    this.named = new Map();
  }

  async open(name) {
    if (!this.named.has(name)) this.named.set(name, new FakeCache());
    return this.named.get(name);
  }

  async match(request) {
    for (const cache of this.named.values()) {
      const hit = await cache.match(request);
      if (hit) return hit;
    }
    return undefined;
  }

  async keys() {
    return [...this.named.keys()];
  }

  async delete(name) {
    return this.named.delete(name);
  }
}

function page(body, headers = {}, extra = {}) {
  const response = new Response(body, { status: 200, headers: { 'Content-Type': 'text/html', ...headers } });
  Object.defineProperty(response, 'type', { value: 'basic' });
  Object.defineProperty(response, 'redirected', { value: Boolean(extra.redirected) });
  return response;
}

function navigation(path) {
  return { url: `${ORIGIN}${path}`, method: 'GET', mode: 'navigate', headers: new Headers() };
}

let handlers;
let fetchMock;

async function loadWorker() {
  vi.resetModules();
  handlers = {};
  const spy = vi.spyOn(globalThis, 'addEventListener').mockImplementation((type, listener) => {
    handlers[type] = listener;
  });
  await import('/static/js/sw.js');
  spy.mockRestore();
}

async function fetchEvent(request) {
  let answer;
  handlers.fetch({ request, respondWith: (value) => { answer = value; } });
  return answer;
}

async function waitFor(event, type) {
  let pending;
  handlers[type]({ ...event, waitUntil: (value) => { pending = value; } });
  await pending;
}

beforeEach(async () => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('caches', new FakeCaches());
  vi.stubGlobal('Notification', { maxActions: 2 });
  globalThis.registration = { showNotification: vi.fn(async () => undefined), getNotifications: vi.fn(async () => []) };
  globalThis.clients = { matchAll: vi.fn(async () => []), openWindow: vi.fn(async () => null), claim: vi.fn() };
  await loadWorker();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete globalThis.registration;
  delete globalThis.clients;
});

describe('new app files and page', () => {
  it('keeps hashed app files after the first load', async () => {
    fetchMock.mockResolvedValue(page('code', { 'Content-Type': 'text/javascript' }));
    const request = { url: `${ORIGIN}/static/app/chunk-AB12.js`, method: 'GET', mode: 'cors', headers: new Headers() };
    expect(await (await fetchEvent(request)).text()).toBe('code');
    fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(await (await fetchEvent(request)).text()).toBe('code');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never keeps the app manifest', async () => {
    const request = { url: `${ORIGIN}/static/app/manifest.json`, method: 'GET', mode: 'cors', headers: new Headers() };
    fetchMock.mockResolvedValue(page('{}'));
    await fetchEvent(request);
    fetchMock.mockRejectedValue(new TypeError('offline'));
    await expect((await fetchEvent(request)).type).toBe('error');
  });

  it('keeps one copy of the page and serves it offline only for its own URLs', async () => {
    fetchMock.mockResolvedValueOnce(page('old chat page'));
    await fetchEvent(navigation('/chat'));
    fetchMock.mockResolvedValueOnce(page('new app', { 'X-Aird-Shell': '1', 'X-Aird-Shell-Scope': 'next,chat' }));
    expect(await (await fetchEvent(navigation('/chat?c=1'))).text()).toBe('new app');
    fetchMock.mockResolvedValueOnce(page('new app', { 'X-Aird-Shell': '1', 'X-Aird-Shell-Scope': 'next,chat' }));
    await fetchEvent(navigation('/chat'));

    fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(await (await fetchEvent(navigation('/chat'))).text()).toBe('new app');
    expect(await (await fetchEvent(navigation('/next'))).text()).toBe('new app');
    expect(await (await fetchEvent(navigation('/files/'))).type).toBe('error');
    const pages = await caches.open('aird-pages-v2');
    expect([...pages.store.keys()]).toEqual([`${ORIGIN}/__aird/next-shell`]);
  });

  it('marks page loads, which fetch() from a worker sends as Sec-Fetch-Dest: empty', async () => {
    fetchMock.mockResolvedValue(page('new app', { 'X-Aird-Shell': '1', 'X-Aird-Shell-Scope': 'calendar' }));
    const reload = navigation('/calendar?account=a1&event=e1');
    reload.headers.set('Accept', 'text/html');
    await fetchEvent(reload);
    const [sent, init] = fetchMock.mock.calls[0];
    expect(sent).toBe(reload);
    expect(init.cache).toBe('reload');
    expect(init.headers.get('X-Aird-Navigation')).toBe('1');
    expect(init.headers.get('Accept')).toBe('text/html');
    expect(reload.headers.has('X-Aird-Navigation')).toBe(false);

    // A script fetching a page's URL is not a page load.
    fetchMock.mockClear();
    await fetchEvent({ url: `${ORIGIN}/calendar`, method: 'GET', mode: 'cors', headers: new Headers() });
    expect(fetchMock.mock.calls[0][1]).toEqual({ cache: 'reload' });
  });

  it('forgets cached pages on sign-out', async () => {
    fetchMock.mockResolvedValue(page('new app', { 'X-Aird-Shell': '1', 'X-Aird-Shell-Scope': 'next' }));
    await fetchEvent(navigation('/next'));
    await waitFor({ origin: ORIGIN, data: { type: 'aird-clear-pages' } }, 'message');
    fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(await (await fetchEvent(navigation('/next'))).type).toBe('error');
  });
});

describe('caches across updates', () => {
  it('forgets the old UI\'s cached pages when a new worker takes over', async () => {
    await (await caches.open('aird-pages-v1')).put(`${ORIGIN}/files/`, page('old files page'));
    await caches.open('aird-static-v6');
    await caches.open('aird-app-v1');
    await waitFor({}, 'activate');
    expect(await caches.keys()).toEqual(['aird-static-v6', 'aird-app-v1']);
    expect(globalThis.clients.claim).toHaveBeenCalled();
  });

  it('prunes static copies the manifest no longer names when it loads the manifest', async () => {
    const statics = await caches.open('aird-static-v6');
    await statics.put(`${ORIGIN}/static/js/chat-ws.js?v=old`, page('old socket code'));
    await statics.put(`${ORIGIN}/static/js/chat-ws.js?v=new`, page('socket code'));
    await statics.put(`${ORIGIN}/static/fonts/a.woff2`, page('font a', { 'X-Aird-Hash': 'a-old' }));
    await statics.put(`${ORIGIN}/static/fonts/b.woff2`, page('font b', { 'X-Aird-Hash': 'b1' }));
    await statics.put(`${ORIGIN}/static/pwa-shell.html`, page('offline page'));
    fetchMock.mockImplementation(async (input) => {
      const url = String(input?.url ?? input);
      if (!url.endsWith('/api/static-manifest')) throw new TypeError(`unexpected fetch of ${url}`);
      return new Response(JSON.stringify({
        build: 'b2',
        files: { 'js/chat-ws.js': 'new', 'fonts/a.woff2': 'a1', 'fonts/b.woff2': 'b1' },
        fonts: { '/static/fonts/a.woff2': 'a1', '/static/fonts/b.woff2': 'b1' },
      }));
    });

    // A font is what loads the manifest.
    const font = { url: `${ORIGIN}/static/fonts/b.woff2`, method: 'GET', mode: 'cors', headers: new Headers() };
    expect(await (await fetchEvent(font)).text()).toBe('font b');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...statics.store.keys()]).toEqual([
      `${ORIGIN}/static/js/chat-ws.js?v=new`,
      `${ORIGIN}/static/fonts/b.woff2`,
      `${ORIGIN}/static/pwa-shell.html`,
    ]);
  });
});

const V2 = {
  v: 2,
  notifyId: 'n1',
  kind: 'mail.new',
  title: 'Ana Lima',
  body: 'Quarterly plan',
  url: '/mail/t1',
  actions: [
    { id: 'archive', title: 'Archive', endpoint: '/api/mail/push-action', token: 'tok-archive-0123456789' },
    { id: 'evil', title: 'Evil', endpoint: 'https://evil.test/api/x', token: 'tok-evil-0123456789' },
  ],
};

describe('PushPayloadV2 notifications', () => {
  it('shows the payload as it is, with only safe buttons', async () => {
    await waitFor({ data: { json: () => V2 } }, 'push');
    const [[title, note]] = globalThis.registration.showNotification.mock.calls;
    expect(title).toBe('Ana Lima');
    expect(note).toMatchObject({ body: 'Quarterly plan', tag: 'aird-next.n1', actions: [{ action: 'archive', title: 'Archive' }] });
    expect(note.data).toMatchObject({ v: 2, url: '/mail/t1', notify_id: 'n1' });
  });

  it('skips a notification this device already showed in a tab', async () => {
    await waitFor({ origin: ORIGIN, data: { type: 'aird-notify-shown', notify_id: 'n1' } }, 'message');
    await waitFor({ data: { json: () => V2 } }, 'push');
    expect(globalThis.registration.showNotification).not.toHaveBeenCalled();
  });

  it('posts the token for a button, and opens the page when that fails', async () => {
    await waitFor({ data: { json: () => V2 } }, 'push');
    const [[, note]] = globalThis.registration.showNotification.mock.calls;
    const notification = { data: note.data, title: 'Ana Lima', close: vi.fn() };

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await waitFor({ notification, action: 'archive' }, 'notificationclick');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/mail/push-action');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(JSON.parse(init.body)).toEqual({ token: 'tok-archive-0123456789' });
    expect(globalThis.clients.openWindow).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(page('sign in', {}, { redirected: true }));
    await waitFor({ notification, action: 'archive' }, 'notificationclick');
    expect(globalThis.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/mail/t1`);
  });

  it('opens the page on a plain click, and never leaves the site', async () => {
    await waitFor({ data: { json: () => ({ ...V2, url: '//evil.test/x', actions: [] }) } }, 'push');
    const [[, note]] = globalThis.registration.showNotification.mock.calls;
    await waitFor({ notification: { data: note.data, close: vi.fn() }, action: '' }, 'notificationclick');
    expect(globalThis.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves the incoming caller display name without replacing the username', async () => {
    const page = { id: 'a', url: ORIGIN + '/files', postMessage: vi.fn() };
    globalThis.clients.matchAll.mockResolvedValue([page]);
    const message = { kind: 'call', title: 'Video call', sender: 'ben', from_display_name: 'Ben: Brooks', conversation_id: 'c1', call_id: 'named', mode: 'video' };
    await waitFor({ data: { json: () => message } }, 'push');
    expect(page.postMessage).toHaveBeenCalledWith({ type: 'aird-call-invite', payload: {
      type: 'call_invite', conversation_id: 'c1', from: 'ben', from_display_name: 'Ben: Brooks', mode: 'video', call_id: 'named',
    } });
    const [[, note]] = globalThis.registration.showNotification.mock.calls;
    expect(note.data).toMatchObject({ from: 'ben', from_display_name: 'Ben: Brooks' });
    await waitFor({ notification: { data: note.data, close: vi.fn() }, action: 'accept' }, 'notificationclick');
    expect(globalThis.clients.openWindow).toHaveBeenCalledWith(expect.stringContaining('call_from=ben'));
    expect(page.postMessage).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ from: 'ben', from_display_name: 'Ben: Brooks' }) }));
  });

  it('stops the ring on every page when the call was answered on another device', async () => {
    const ringing = { tag: 'aird-call.c1.k1.video', data: { kind: 'call', call_id: 'k1', conversation_id: 'c1' }, close: vi.fn() };
    const other = { tag: 'aird-chat-c2', data: { kind: 'chat', conversation_id: 'c2' }, close: vi.fn() };
    globalThis.registration.getNotifications.mockResolvedValue([ringing, other]);
    // Client.postMessage returns nothing: every page must still hear it.
    const pages = [{ id: 'a', postMessage: vi.fn(() => undefined) }, { id: 'b', postMessage: vi.fn(() => undefined) }];
    globalThis.clients.matchAll.mockResolvedValue(pages);
    const answered = { title: 'Answered on another device', kind: 'call_answered', type: 'call_answered', conversation_id: 'c1', call_id: 'k1', tag: 'aird-answered-k1' };
    await waitFor({ data: { json: () => answered } }, 'push');
    expect(ringing.close).toHaveBeenCalled();
    expect(other.close).not.toHaveBeenCalled();
    expect(globalThis.registration.showNotification).not.toHaveBeenCalled();
    for (const client of pages) {
      expect(client.postMessage).toHaveBeenCalledWith({ type: 'aird-call-answered', payload: { type: 'call_answered', conversation_id: 'c1', call_id: 'k1' } });
    }
    // A late push of the same call no longer rings.
    await waitFor({ data: { json: () => ({ kind: 'call', title: 'Video call', sender: 'LSVK', conversation_id: 'c1', call_id: 'k1', mode: 'video' }) } }, 'push');
    expect(globalThis.registration.showNotification).not.toHaveBeenCalled();
  });

  it('leaves old chat pushes to the old code', async () => {
    await waitFor({ data: { json: () => ({ title: 'Bo', body: 'hi', conversation_id: 'c1', message_id: 'm1' }) } }, 'push');
    const [[title, note]] = globalThis.registration.showNotification.mock.calls;
    expect(title).toBe('Bo');
    expect(note.data).toMatchObject({ kind: 'chat', url: '/chat?c=c1' });
  });
});
