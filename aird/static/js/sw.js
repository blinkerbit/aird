/**
 * Aird PWA service worker: cached static files, transfer retry sync, Web Push.
 */
'use strict';

/* Encrypted storage streams (/__e2ee/<token>); the worker still works without them. */
try { globalThis.importScripts('/static/js/sw-e2ee-stream.js'); } catch { /* the stream is optional */ }
/* Sealed push text (payload.e2e) opened with this device's keys; without it the fallback shows. */
try { globalThis.importScripts('/static/js/sw-e2ee-push.js'); } catch { /* the push opener is optional */ }

const STATIC_CACHE = 'aird-static-v6';
const viewingChatByClient = new Map();
const shownNotifyIds = new Set();
const endedCallIds = new Set();
let pendingCallAction = null;
let ringingCall = null;
/* v2: activating a worker deletes v1, and with it the pages the old UI's
   server-rendered handlers left there. */
const PAGE_CACHE = 'aird-pages-v2';
const SHELL = '/static/pwa-shell.html';
/* The new web app (web/, aird/next/shell.py): hashed files under /static/app/,
   and one copy of its page (it holds no user content, only the username) kept in
   PAGE_CACHE under NEXT_SHELL_KEY instead of one copy per URL. */
const APP_CACHE = 'aird-app-v1';
const APP_CACHE_MAX = 600;
const NEXT_SHELL_KEY = '/__aird/next-shell';
const MANIFEST_MS = 30 * 60 * 1000;
let fontHashes = Object.create(null);
let manifestBuild = '';
let manifestLoadedAt = 0;
let manifestFlight = null;

globalThis.addEventListener('install', () => {
  /* A new worker waits until the page is idle and posts aird-skip-waiting. */
});

globalThis.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([STATIC_CACHE, PAGE_CACHE, APP_CACHE]);
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k)));
      await globalThis.clients.claim();
    })()
  );
});

function bypassCache(request, url) {
  if (request.method !== 'GET' || url.origin !== globalThis.location.origin) return true;
  if (request.headers.has('range')) return true;
  const path = url.pathname;
  if (path.startsWith('/api/') || path.startsWith('/ws')) return true;
  if (path.startsWith('/application/') || path.startsWith('/if/') || path.startsWith('/flows/')) return true;
  if (path.startsWith('/outpost.goauthentik.io')) return true;
  if (path === '/sw.js' || path === '/sw-transfer.js' || path === '/health') return true;
  if (path === '/login' || path === '/logout' || path === '/admin/login') return true;
  return url.searchParams.get('download') === '1';
}

function isStaticAsset(url) {
  return url.pathname.startsWith('/static/') || url.pathname === '/manifest.webmanifest';
}

function isHashedStatic(url) {
  if (!url.pathname.startsWith('/static/')) return false;
  if (!url.searchParams.get('v')) return false;
  return /\.(js|mjs|css|png|svg|webp|gif|jpg|jpeg|ico|woff2?)$/.test(url.pathname);
}

function isAppCode(url) {
  return url.pathname.startsWith('/static/js/') || url.pathname.startsWith('/static/css/');
}

function isNextAppFile(url) {
  const path = url.pathname;
  return path.startsWith('/static/app/') && path !== '/static/app/manifest.json' && !path.startsWith('/static/app/manifests/');
}

async function appCacheFirst(request) {
  const cache = await caches.open(APP_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (canStore(response)) {
      await cache.put(request, response.clone());
      const keys = await cache.keys();
      await Promise.all(keys.slice(0, Math.max(0, keys.length - APP_CACHE_MAX)).map((key) => cache.delete(key)));
    }
    return response;
  } catch {
    return Response.error();
  }
}

function isNextShell(response) {
  return Boolean(response && response.headers.get('x-aird-shell') === '1');
}

async function nextShellFor(url) {
  const cache = await caches.open(PAGE_CACHE);
  const page = await cache.match(NEXT_SHELL_KEY);
  if (!page) return null;
  const scope = String(page.headers.get('x-aird-shell-scope') || '').split(',').filter(Boolean);
  const first = url.pathname.split('/')[1] || '';
  return scope.includes(first) ? page : null;
}

function isFont(url) {
  return url.pathname.startsWith('/static/fonts/') && /\.woff2?$/.test(url.pathname);
}

function canStore(response) {
  return response && response.ok && response.type === 'basic' && !response.headers.has('set-cookie');
}

async function cacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (canStore(response)) await cache.put(request, response.clone());
    return response;
  } catch {
    return Response.error();
  }
}

async function networkOnly(request) {
  try {
    return await fetch(request, { cache: 'reload' });
  } catch {
    return Response.error();
  }
}

async function networkFirstAsset(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request, { cache: 'reload' });
    if (canStore(response)) await cache.put(request, response.clone());
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    return Response.error();
  }
}

async function rememberPage(request, response) {
  if (request.mode !== 'navigate' || !canStore(response)) return;
  const cache = await caches.open(PAGE_CACHE);
  if (isNextShell(response)) {
    /* One copy for every URL it serves; an old page kept for this URL is stale now. */
    await cache.put(NEXT_SHELL_KEY, response.clone());
    await cache.delete(request);
  } else {
    await cache.put(request, response.clone());
  }
}

/* fetch() from a worker goes out as Sec-Fetch-Dest: empty, even when it loads the
   page a tab is navigating to, so the server can't tell it from a script's fetch
   and would not give a reload the new app's page (aird/next/shell.py
   is_navigation). Page loads carry this header instead. */
const NAVIGATION_HEADER = 'X-Aird-Navigation';

function pageInit(request) {
  if (request.mode !== 'navigate') return { cache: 'reload' };
  const headers = new Headers(request.headers);
  headers.set(NAVIGATION_HEADER, '1');
  return { cache: 'reload', headers };
}

async function networkFirstPage(request) {
  try {
    const response = await fetch(request, pageInit(request));
    await rememberPage(request, response);
    return response;
  } catch {
    const next = request.mode === 'navigate' ? await nextShellFor(new URL(request.url)) : null;
    if (next) return next;
    const cached = await caches.match(request);
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shell = await caches.match(SHELL);
      if (shell) return shell;
    }
    return Response.error();
  }
}

/* The manifest (aird/assets.py) names every static file's current hash. Each
   load prunes STATIC_CACHE by it: a copy kept under any other ?v= is stale, and
   so is a font whose hash changed. A worker seldom lives from one build to the
   next, so this does not wait for a build change it saw itself. */
async function rememberManifest(data) {
  if (!data || typeof data !== 'object') return;
  const files = data.files && typeof data.files === 'object' ? data.files : {};
  const nextFonts = data.fonts && typeof data.fonts === 'object' ? data.fonts : {};
  const valid = new Set();
  for (const hash of Object.values(files)) {
    if (hash) valid.add(String(hash));
  }
  fontHashes = nextFonts;
  manifestBuild = String(data.build || '') || manifestBuild;
  manifestLoadedAt = Date.now();
  if (valid.size) await pruneStatic(valid, nextFonts);
}

async function pruneStatic(valid, fonts) {
  const cache = await caches.open(STATIC_CACHE);
  const keys = await cache.keys();
  await Promise.all(keys.map(async (req) => {
    let url;
    try { url = new URL(req.url); } catch { return; }
    const version = url.searchParams.get('v');
    if (version) {
      if (!valid.has(version)) await cache.delete(req);
      return;
    }
    if (!url.pathname.startsWith('/static/fonts/')) return;
    const expected = fonts[url.pathname];
    const cached = await cache.match(req);
    const got = cached && cached.headers.get('X-Aird-Hash');
    if (expected && got && got !== expected) await cache.delete(req);
  }));
}

function loadManifest(force) {
  if (!force && manifestBuild && Date.now() - manifestLoadedAt < MANIFEST_MS) {
    return Promise.resolve();
  }
  if (manifestFlight) return manifestFlight;
  manifestFlight = (async () => {
    try {
      const res = await fetch(new URL('/api/static-manifest', globalThis.location.origin), { cache: 'reload' });
      if (!res.ok) return;
      await rememberManifest(await res.json());
    } catch {
      /* offline: keep the last stashed fonts */
    } finally {
      manifestFlight = null;
    }
  })();
  return manifestFlight;
}

async function fontCacheFirst(request, url) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  try {
    await loadManifest(false);
  } catch {
    /* manifest stays empty offline */
  }
  const expected = fontHashes[url.pathname];
  const cachedHash = cached && cached.headers.get('X-Aird-Hash');
  if (cached && expected && cachedHash === expected) return cached;
  if (cached && !manifestBuild) return cached;
  try {
    const response = await fetch(request, { cache: 'reload' });
    if (!canStore(response) || !expected) return response;
    const headers = new Headers(response.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    headers.set('X-Aird-Hash', expected);
    const stored = new Response(await response.blob(), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
    await cache.put(request, stored.clone());
    return stored;
  } catch {
    if (cached) return cached;
    return Response.error();
  }
}

globalThis.addEventListener('fetch', (event) => {
  let url;
  try {
    url = new URL(event.request.url);
  } catch {
    return;
  }
  if (globalThis.airdE2EEStream?.(event, url)) return;
  if (bypassCache(event.request, url)) return;
  if (isNextAppFile(url)) {
    event.respondWith(appCacheFirst(event.request));
    return;
  }
  if (url.pathname === SHELL || url.pathname === '/manifest.webmanifest') {
    event.respondWith(networkFirstAsset(event.request, STATIC_CACHE));
    return;
  }
  if (isHashedStatic(url) && isAppCode(url)) {
    /* Always revalidate scripts and styles. A stale ?v= must not keep old chat code. */
    event.respondWith(networkFirstAsset(event.request, STATIC_CACHE));
    return;
  }
  if (isHashedStatic(url)) {
    event.respondWith(cacheFirst(event.request));
    return;
  }
  if (isFont(url)) {
    event.respondWith(fontCacheFirst(event.request, url));
    return;
  }
  if (isStaticAsset(url)) {
    event.respondWith(networkOnly(event.request));
    return;
  }
  event.respondWith(networkFirstPage(event.request));
});

globalThis.addEventListener('sync', (event) => {
  if (event.tag === 'aird-transfer-retry') {
    event.waitUntil(notifyClientsRetry());
  }
});

async function notifyClientsRetry() {
  const clients = await globalThis.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage({ type: 'aird-transfer-retry' });
  }
}

globalThis.addEventListener('push', (event) => {
  event.waitUntil(handlePush(event));
});

async function handlePush(event) {
  let data = {};
  try {
    if (event.data) {
      data = event.data.json();
    }
  } catch {
    try {
      data = { body: event.data ? event.data.text() : 'New notification' };
    } catch {
      data = {};
    }
  }
  if (data && data.e2e && globalThis.airdE2EEPush) data = await globalThis.airdE2EEPush.open(data);

  if (data && data.v === 2) {
    await showNextNotification(data);
    return;
  }
  if (data.kind === 'call_end' || data.type === 'call_end') {
    await stopCallAlert(data);
    return;
  }
  // Answered on another of this person's devices. Pages still ringing stop; the page that answered is in the call
  // and ignores it, which a call_end would not.
  if (data.kind === 'call_answered' || data.type === 'call_answered') {
    await stopCallAlert(data, 'call_answered');
    return;
  }
  const incomingCall = data.kind === 'call' || String(data.tag || '').startsWith('aird-call.');
  if (data.call_id && endedCallIds.has(String(data.call_id))) return;
  if (!incomingCall && data.notify_id && shownNotifyIds.has(String(data.notify_id))) return;
  const title = data.title || data.sender || 'Aird';
  const body = data.body || data.preview || 'New message';
  const convId = String(data.conversation_id || '');
  const url = data.url || (convId ? `/chat?c=${encodeURIComponent(convId)}` : '/chat');
  const callMode = data.mode === 'video' || data.mode === 'audio'
    ? data.mode
    : (/video/i.test(String(data.title || data.body || data.preview || '')) ? 'video' : 'audio');
  const isCall = data.kind === 'call' || String(data.tag || '').startsWith('aird-call');
  const tag = (isCall && convId && data.call_id)
    ? `aird-call.${convId}.${data.call_id}.${callMode}`
    : (data.tag || (data.message_id ? `aird-msg-${data.message_id}` : (convId ? `aird-chat-${convId}` : 'aird-notify')));
  const unread = Number(data.unread_total);

  const windows = await globalThis.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const onThisChat = !isCall && windows.some((client) => clientIsWatching(client, convId));
  if (!isCall && convId) {
    for (const client of windows) {
      try {
        client.postMessage({
          type: 'aird-chat-push',
          conversation_id: convId,
          message_id: data.message_id || '',
        });
      } catch { /* closed */ }
    }
  }
  if (isCall && data.call_id && convId) {
    const invitePayload = {
      type: 'call_invite',
      conversation_id: convId,
      from: data.sender || title,
      ...(data.from_display_name ? { from_display_name: data.from_display_name } : {}),
      mode: callMode,
      call_id: data.call_id,
    };
    ringingCall = { payload: invitePayload, at: Date.now() };
    for (const client of windows) {
      try { client.postMessage({ type: 'aird-call-invite', payload: invitePayload }); } catch { /* closed */ }
    }
  }
  if (!onThisChat) {
    const note = {
      body,
      icon: '/static/img/pwa-icon-192.png',
      badge: '/static/img/pwa-icon-192.png',
      tag,
      renotify: true,
      requireInteraction: isCall,
      silent: false,
      vibrate: isCall ? [200, 100, 200, 100, 200] : [80, 40, 80],
      data: {
        url,
        conversation_id: convId,
        message_id: data.message_id || '',
        kind: isCall ? 'call' : 'chat',
        call_id: data.call_id || '',
        from: data.sender || title,
        ...(isCall && data.from_display_name ? { from_display_name: data.from_display_name } : {}),
        mode: callMode,
        notify_id: data.notify_id || '',
      },
    };
    const maxActions = globalThis.Notification?.maxActions || 0;
    if (isCall && maxActions >= 2) {
      note.actions = [
        { action: 'accept', title: 'Accept' },
        { action: 'decline', title: 'Decline' },
      ];
    }
    try {
      await globalThis.registration.showNotification(title, note);
    } catch {
      delete note.actions;
      note.requireInteraction = false;
      await globalThis.registration.showNotification(title, note);
    }
  }
  if (typeof navigator.setAppBadge === 'function' && Number.isFinite(unread)) {
    if (unread > 0) await navigator.setAppBadge(unread);
    else await navigator.clearAppBadge();
  }
}

async function stopCallAlert(data, endType = 'call_end') {
  const callId = String(data.call_id || '');
  const convId = String(data.conversation_id || '');
  if (callId) {
    endedCallIds.add(callId);
    if (endedCallIds.size > 30) endedCallIds.delete(endedCallIds.values().next().value);
  }
  if (ringingCall) {
    const ringingId = String(ringingCall.payload?.call_id || '');
    if (callId && ringingId === callId) ringingCall = null;
    else if (!callId && !ringingId) ringingCall = null;
  }
  const notes = await globalThis.registration.getNotifications();
  notes.forEach((note) => {
    const tag = String(note.tag || '');
    const noteCall = String(note.data?.call_id || '');
    const callNote = note.data?.kind === 'call' || tag.startsWith('aird-call.');
    if (!callNote) return;
    if (callId && noteCall === callId) note.close();
    else if (callId && tag.includes(`.${callId}.`)) note.close();
    else if (!callId && convId && String(note.data?.conversation_id || '') === convId) note.close();
  });
  const answered = endType === 'call_answered';
  const message = answered
    ? { type: 'aird-call-answered', payload: { type: 'call_answered', conversation_id: convId, call_id: callId } }
    : { type: 'aird-call-end', payload: { type: 'call_end', conversation_id: convId, call_id: callId } };
  const windows = await globalThis.clients.matchAll({ type: 'window', includeUncontrolled: true });
  windows.forEach((client) => tell(client, message));
}

// Client.postMessage returns nothing, so a `.catch` on it threw after the first page and the rest never heard.
function tell(client, message) {
  try { client.postMessage(message); } catch { /* closed */ }
}

function watchedIds(row) {
  if (Array.isArray(row.conversation_ids) && row.conversation_ids.length) return row.conversation_ids.map((id) => String(id || '')).filter(Boolean);
  return row.conversation_id ? [String(row.conversation_id)] : [];
}

function clientIsWatching(client, convId) {
  if (!convId || client.visibilityState !== 'visible' || !client.focused) return false;
  const row = viewingChatByClient.get(client.id);
  if (!row || !watchedIds(row).includes(String(convId))) return false;
  return Date.now() - row.at < 2000;
}

function callDataFromNotification(notification) {
  const data = notification?.data || {};
  if (data.kind === 'call' && data.call_id && data.conversation_id) return data;
  const parts = String(notification?.tag || '').split('.');
  if (parts[0] !== 'aird-call' || !parts[1] || !parts[2]) return null;
  return {
    url: `/chat?c=${encodeURIComponent(parts[1])}`,
    conversation_id: parts[1],
    call_id: parts[2],
    mode: parts[3] === 'video' ? 'video' : 'audio',
    from: notification.title || 'Call',
    kind: 'call',
  };
}

function callOpenUrl(data, action) {
  const url = new URL(data.url || '/chat', globalThis.location.origin);
  if (!url.searchParams.get('c') && data.conversation_id) url.searchParams.set('c', data.conversation_id);
  url.searchParams.set('call_action', action);
  url.searchParams.set('call_id', data.call_id);
  url.searchParams.set('call_mode', data.mode || 'audio');
  if (data.from) url.searchParams.set('call_from', data.from);
  return url.href;
}

/* PushPayloadV2 (aird/next/contracts/wire.schema.json): built by the server, shown as is. */
function sitePath(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') ? value : '';
}

function nextAction(item) {
  if (!item || typeof item.id !== 'string' || typeof item.title !== 'string' || typeof item.token !== 'string') return null;
  const endpoint = sitePath(item.endpoint);
  if (!endpoint.startsWith('/api/')) return null;
  return { id: item.id.slice(0, 64), title: item.title.slice(0, 64), endpoint, token: item.token };
}

async function showNextNotification(data) {
  const id = String(data.notifyId || '');
  if (id && shownNotifyIds.has(id)) return;
  const actions = (Array.isArray(data.actions) ? data.actions : []).map(nextAction).filter(Boolean).slice(0, 2);
  const note = {
    body: String(data.body || ''),
    icon: '/static/img/pwa-icon-192.png',
    badge: '/static/img/pwa-icon-192.png',
    tag: String(data.tag || (id ? `aird-next.${id}` : 'aird-next')),
    renotify: Boolean(data.tag),
    data: { v: 2, url: sitePath(data.url) || '/', notify_id: id, kind: String(data.kind || ''), actions },
  };
  if (actions.length && (globalThis.Notification?.maxActions || 0) > 0) {
    note.actions = actions.map((item) => ({ action: item.id, title: item.title }));
  }
  try {
    await globalThis.registration.showNotification(String(data.title || 'Aird'), note);
  } catch {
    delete note.actions;
    await globalThis.registration.showNotification(String(data.title || 'Aird'), note);
  }
  const badge = Number(data.badge);
  if (typeof navigator.setAppBadge === 'function' && Number.isFinite(badge)) {
    if (badge > 0) await navigator.setAppBadge(badge);
    else await navigator.clearAppBadge();
  }
}

/* A notification button: POST its signed one-time token (the worker has no XSRF token).
   If that fails, open the notification's page so the person can act there. */
async function runNextAction(item, url) {
  try {
    const response = await fetch(item.endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: item.token }),
    });
    /* A redirect means the sign-in page answered, not the endpoint. */
    if (response.ok && !response.redirected) return;
  } catch { /* offline: fall through */ }
  await openOrFocus(url);
}

globalThis.addEventListener('notificationclick', (event) => {
  const note = event.notification;
  if (note.data?.v === 2) {
    note.close();
    const url = sitePath(note.data.url) || '/';
    const chosen = event.action ? (note.data.actions || []).find((item) => item.id === event.action) : null;
    event.waitUntil(chosen ? runNextAction(chosen, url) : openOrFocus(url));
    return;
  }
  const data = callDataFromNotification(note);
  if (data?.call_id) {
    const action = event.action === 'accept' || event.action === 'decline' ? event.action : 'open';
    const payload = {
      type: 'call_invite',
      conversation_id: data.conversation_id,
      from: data.from || note.title || 'Call',
      ...(data.from_display_name ? { from_display_name: data.from_display_name } : {}),
      mode: data.mode || 'audio',
      call_id: data.call_id,
    };
    const target = callOpenUrl(data, action);
    // Android drops the click unless openWindow is the first client call.
    const launch = action === 'decline' ? null : globalThis.clients.openWindow(target);
    event.waitUntil(deliverCallAction(action, payload, launch, note));
    return;
  }
  note.close();
  const target = (note.data && note.data.url) || '/files/';
  event.waitUntil(openOrFocus(target));
});

async function deliverCallAction(action, payload, launch, note) {
  const msg = { type: 'aird-call-action', action, payload };
  pendingCallAction = { ...msg, at: Date.now() };
  let opened = null;
  if (launch) {
    try { opened = await launch; } catch { opened = null; }
  }
  const windows = await globalThis.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const settled = { type: 'aird-call-settled', action, payload };
  if (opened) {
    // The new page joins from its URL. Other pages only stop ringing.
    pendingCallAction = null;
    windows.filter((client) => client.id !== opened.id).forEach((client) => tell(client, settled));
    try { if (opened.focus) await opened.focus(); } catch { /* ignore */ }
  } else {
    const target = windows.find((client) => client.visibilityState === 'visible') || windows[0];
    if (target) {
      tell(target, msg);
      windows.filter((client) => client.id !== target.id).forEach((client) => tell(client, settled));
      try { if (target.focus) await target.focus(); } catch { /* ignore */ }
    }
  }
  try { note?.close(); } catch { /* already closed */ }
}

async function openOrFocus(url) {
  const abs = new URL(url, globalThis.location.origin).href;
  const clients = await globalThis.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    if (client.url.startsWith(globalThis.location.origin) && 'focus' in client) {
      await client.focus();
      if ('navigate' in client) {
        try {
          await client.navigate(abs);
          return;
        } catch {
          /* fall through */
        }
      }
      client.postMessage({ type: 'aird-navigate', url: abs });
      return;
    }
  }
  await globalThis.clients.openWindow(abs);
}

globalThis.addEventListener('message', (event) => {
  if (event.origin !== globalThis.location.origin) return;
  const data = event.data || {};
  if ((data.type === 'aird-calls-ready' || data.type === 'aird-call-peek') && event.source && ringingCall) {
    const ringingId = String(ringingCall.payload?.call_id || '');
    if (ringingId && endedCallIds.has(ringingId)) ringingCall = null;
    if (ringingCall && Date.now() - ringingCall.at < 60000) {
      event.source.postMessage({ type: 'aird-call-invite', payload: ringingCall.payload });
    } else {
      ringingCall = null;
    }
  }
  if (data.type === 'aird-call-clear') {
    const callId = String(data.call_id || '');
    const convId = String(data.conversation_id || '');
    if (callId) endedCallIds.add(callId);
    if (ringingCall) {
      const ringingId = String(ringingCall.payload?.call_id || '');
      if (!callId || !ringingId || ringingId === callId) ringingCall = null;
    }
    event.waitUntil((async () => {
      const notes = await globalThis.registration.getNotifications();
      notes.forEach((note) => {
        const tag = String(note.tag || '');
        const noteCall = String(note.data?.call_id || '');
        const callNote = note.data?.kind === 'call' || tag.startsWith('aird-call.');
        if (!callNote) return;
        if (callId && (noteCall === callId || tag.includes(`.${callId}.`))) note.close();
        else if (!callId && convId && String(note.data?.conversation_id || '') === convId) note.close();
        else if (!callId && !convId) note.close();
      });
    })());
  }
  if (data.type === 'aird-notify-shown' && data.notify_id) {
    const id = String(data.notify_id);
    shownNotifyIds.add(id);
    if (shownNotifyIds.size > 100) {
      const oldest = shownNotifyIds.values().next().value;
      shownNotifyIds.delete(oldest);
    }
    event.waitUntil((async () => {
      const notes = await globalThis.registration.getNotifications();
      notes.forEach((note) => {
        if (String(note.data?.notify_id || '') === id) note.close();
      });
    })());
  }
  if (data.type === 'aird-calls-ready' && event.source && pendingCallAction) {
    if (Date.now() - pendingCallAction.at < 60000) {
      event.source.postMessage(pendingCallAction);
    }
    pendingCallAction = null;
  }
  if (data.type === 'aird-skip-waiting') {
    globalThis.skipWaiting();
  }
  if (data.type === 'aird-badge') {
    const n = Math.max(0, Math.floor(Number(data.count) || 0));
    event.waitUntil((async () => {
      if (typeof navigator.setAppBadge !== 'function') return;
      if (n > 0) await navigator.setAppBadge(n);
      else await navigator.clearAppBadge();
    })());
  }
  if (data.type === 'aird-clear-pages') {
    event.waitUntil(caches.delete(PAGE_CACHE));
  }
  if (data.type === 'aird-viewing-chat') {
    const id = event.source?.id;
    // A page that says it is hidden or not focused is reading nothing: keep its notifications.
    // Older pages send only conversation_id, and only while it is on screen.
    const hidden = data.visible === false;
    const convId = hidden ? '' : String(data.conversation_id || '');
    const ids = !hidden && Array.isArray(data.conversation_ids) ? data.conversation_ids.map((one) => String(one || '')).filter(Boolean) : [];
    const all = ids.length ? ids : convId ? [convId] : [];
    if (id) viewingChatByClient.set(id, { conversation_id: convId, conversation_ids: all, at: Date.now() });
    for (const one of all) event.waitUntil(clearChatNotification(one));
  }
});

async function clearChatNotification(convId) {
  const notes = await globalThis.registration.getNotifications();
  notes.forEach((note) => {
    const tag = String(note.tag || '');
    if (tag.startsWith('aird-call')) return;
    const sameChat = String(note.data?.conversation_id || '') === convId
      || tag === `aird-chat-${convId}`;
    if (sameChat) note.close();
  });
}
