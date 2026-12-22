/**
 * Shared /ws/chat connection — one socket per tab, auto-reconnect, fan-out to subscribers.
 *
 * Mobile/PWA often freezes the page with readyState still OPEN. Poll skips while
 * "open", so we heartbeat and probe on wake. Do not blindly tear down the socket:
 * Enhanced Secure Chat rooms die if we reconnect while the peer is mid-session.
 */
import { createReconnectingSocket, sameOriginWsUrl } from './core/ws.js';

(function (global) {
  'use strict';

  if (global.AirdChatWS) return;

  const PING_MS = 25000;
  const PROBE_MS = 2000;
  /**
   * A socket can die without closing (mobile network change, NAT timeout) and
   * still report OPEN; anything sent then is lost. No pong this long → reconnect.
   */
  const PONG_WAIT_MS = 10000;
  /**
   * Others see this person online while an Aird page is on screen. A page in
   * the background says so at once (the server waits a minute before showing
   * them away); one hidden this long opens any new socket as away.
   */
  const AWAY_AFTER_MS = 60000;
  const listeners = new Set();
  let hiddenSince = 0;
  let pingTimer = null;
  let probeTimer = null;
  let pongTimer = null;
  let lastPongAt = 0;

  function hasChatUi() {
    const path = global.location.pathname;
    const onChatPage = path === '/chat' || path.startsWith('/chat/');
    return onChatPage
      || Boolean(global.document.querySelector('a[href="/chat"]'))
      || Boolean(global.document.getElementById('chatUnreadBadge'))
      // The new web app's page (aird/next/shell.py) uses the socket for live updates.
      || global.document.documentElement.dataset.airdLive === '1';
  }

  function emit(payload) {
    listeners.forEach((fn) => {
      try { fn(payload); } catch { /* subscriber errors stay local */ }
    });
    try {
      global.dispatchEvent(new CustomEvent('aird:chat', { detail: payload }));
    } catch { /* no window in some tests */ }
  }

  const live = createReconnectingSocket({
    delayMs: 250,
    url: () => sameOriginWsUrl(awayLong() ? '/ws/chat?available=0' : '/ws/chat'),
    onOpen() {
      lastPongAt = Date.now();
      startPing();
      if (!pageVisible()) sayAvailable();
      emit({ type: 'chat_ws_open' });
    },
    onJson(payload) {
      if (payload?.type === 'pong') lastPongAt = Date.now();
      emit(payload);
    },
    onJsonError() { /* malformed frame */ },
    onClose() {
      stopPing();
      clearProbe();
      emit({ type: 'chat_ws_close' });
    },
  });

  function clearProbe() {
    if (probeTimer == null) return;
    clearTimeout(probeTimer);
    probeTimer = null;
  }

  function stopPing() {
    if (pongTimer != null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
    if (pingTimer == null) return;
    clearInterval(pingTimer);
    pingTimer = null;
  }

  function pageVisible() {
    return global.document?.visibilityState !== 'hidden';
  }

  function awayLong() {
    return !pageVisible() && hiddenSince > 0 && Date.now() - hiddenSince >= AWAY_AFTER_MS;
  }

  function sayAvailable() {
    if (live.isOpen()) live.send({ type: 'chat_available', online: pageVisible() });
  }

  function ping() {
    if (!live.isOpen()) return;
    const sentAt = Date.now();
    if (!live.send({ type: 'ping' })) {
      live.reconnect();
      return;
    }
    if (pongTimer != null) return;
    pongTimer = setTimeout(() => {
      pongTimer = null;
      if (lastPongAt >= sentAt) return;
      // A hidden page's timers run late; wake() probes again when it is shown.
      if (!pageVisible()) return;
      live.reconnect();
    }, PONG_WAIT_MS);
  }

  function startPing() {
    stopPing();
    pingTimer = setInterval(ping, PING_MS);
  }

  function connect() {
    if (!hasChatUi()) return;
    live.connect();
  }

  function reconnect() {
    if (!hasChatUi()) return;
    clearProbe();
    live.reconnect();
  }

  /** Resolve true once the shared chat socket is open (or already is). */
  function whenOpen(timeoutMs = 10000) {
    return new Promise((resolve) => {
      if (live.isOpen()) {
        resolve(true);
        return;
      }
      connect();
      let timer = null;
      const finish = (ok) => {
        if (timer != null) clearTimeout(timer);
        off();
        resolve(ok);
      };
      const off = subscribe((msg) => {
        if (msg?.type === 'chat_ws_open') finish(true);
      });
      timer = setTimeout(() => finish(false), Math.max(500, timeoutMs));
    });
  }

  /**
   * Resume after background / network / push. Prefer a ping/pong probe over
   * closing the socket — Enhanced Secure needs the same connection to stay up.
   */
  function wake(reason) {
    if (!hasChatUi()) return;
    emit({ type: 'chat_wake', reason: reason || 'wake' });
    if (!live.isOpen()) {
      live.reconnect();
      return;
    }
    // A probe is already waiting for its pong. Starting another would push the
    // reconnect back every time something wakes the socket.
    if (probeTimer != null) return;
    const sentAt = Date.now();
    if (!live.send({ type: 'ping' })) {
      live.reconnect();
      return;
    }
    probeTimer = setTimeout(() => {
      probeTimer = null;
      if (lastPongAt >= sentAt) return;
      live.reconnect();
    }, PROBE_MS);
  }

  function send(payload) {
    return live.send(payload);
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function isOpen() {
    return live.isOpen();
  }

  function onVisibility() {
    if (!pageVisible()) {
      if (!hiddenSince) hiddenSince = Date.now();
      sayAvailable();
      return;
    }
    hiddenSince = 0;
    sayAvailable();
    wake('visible');
  }

  global.AirdChatWS = { connect, reconnect, wake, whenOpen, send, subscribe, isOpen };

  if (!pageVisible()) hiddenSince = Date.now();

  if (global.document.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', connect);
  } else {
    connect();
  }

  global.document.addEventListener('visibilitychange', onVisibility);
  global.addEventListener('online', () => wake('online'));
  global.addEventListener('pageshow', (ev) => {
    if (ev.persisted) wake('pageshow');
  });
  global.navigator?.serviceWorker?.addEventListener('message', (ev) => {
    if (ev.data?.type === 'aird-chat-push') wake('push');
  });
})(globalThis);
