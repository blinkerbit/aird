/**
 * PWA install prompt + Web Push subscription for Aird.
 */
import { apiFetch } from './core/http.js';

(function () {
  'use strict';

  const LS_NOTIFY = 'aird.chat.browserNotify';
  let deferredPrompt = null;
  let swReg = null;

  function qs(id) {
    return document.getElementById(id);
  }

  globalThis.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    updateInstallButton();
  });

  function isStandalone() {
    return (
      globalThis.matchMedia('(display-mode: standalone)').matches
      || globalThis.navigator.standalone === true
    );
  }

  function isIos() {
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  async function ensureServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    if (globalThis.location.pathname.startsWith('/webmail')) return null;
    if (swReg) return swReg;
    try {
      swReg = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
      return swReg;
    } catch (err) {
      console.debug('SW register failed', err);
      return null;
    }
  }

  function updateInstallButton() {
    const btn = qs('airdPwaInstallBtn');
    if (!btn) return;
    if (isStandalone()) {
      btn.classList.add('hidden');
      return;
    }
    // Keep the button visible. Chromium may fire beforeinstallprompt later.
    btn.classList.remove('hidden');
  }

  function showIosHelp() {
    let dlg = qs('airdPwaIosDialog');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'airdPwaIosDialog';
      dlg.className = 'modal';
      dlg.innerHTML = `
        <div class="modal-box max-w-sm">
          <h3 class="font-bold text-lg">Install Aird</h3>
          <p class="py-3 text-sm opacity-80">
            On iPhone/iPad: tap <strong>Share</strong>
            <svg class="inline w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v12"/><path d="M5 12l7-7 7 7"/><path d="M5 19h14"/></svg>
            then <strong>Add to Home Screen</strong>.
          </p>
          <p class="text-xs opacity-60 mb-2">After installing, open Aird from the home screen and enable notifications in Profile for alerts when the app is closed.</p>
          <form method="dialog" class="modal-action">
            <button class="btn btn-primary btn-sm">Got it</button>
          </form>
        </div>
        <form method="dialog" class="modal-backdrop"><button>close</button></form>`;
      document.body.appendChild(dlg);
    }
    dlg.showModal();
  }

  async function onInstallClick() {
    if (isIos()) {
      showIosHelp();
      return;
    }
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try {
        await deferredPrompt.userChoice;
      } catch { /* ignore */ }
      deferredPrompt = null;
      updateInstallButton();
      return;
    }
    // Fallback instructions for browsers without beforeinstallprompt
    alert('To install Aird: use your browser menu → “Install app” or “Add to Home screen”.');
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function fetchVapidPublicKey() {
    const res = await apiFetch('/api/pwa/vapid-public-key', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('VAPID key unavailable');
    const data = await res.json();
    return data.publicKey;
  }

  async function postJson(url, body) {
    const res = await apiFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || res.statusText);
    }
    return res.json();
  }

  async function subscribePush() {
    const reg = await ensureServiceWorker();
    if (!reg || !('PushManager' in globalThis)) {
      throw new Error('Push messaging is not supported in this browser');
    }
    if (Notification.permission !== 'granted') {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') throw new Error('Notification permission denied');
    }
    const publicKey = await fetchVapidPublicKey();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    await postJson('/api/pwa/push-subscribe', sub.toJSON());
    localStorage.setItem(LS_NOTIFY, '1');
    return sub;
  }

  async function unsubscribePush() {
    const reg = await ensureServiceWorker();
    if (!reg) return;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      try {
        await postJson('/api/pwa/push-unsubscribe', { endpoint: sub.endpoint });
      } catch { /* ignore */ }
      await sub.unsubscribe();
    }
    localStorage.setItem(LS_NOTIFY, '0');
  }

  /** Prefer SW notification when available (works better in PWA / background). */
  async function showViaServiceWorker(payload) {
    const reg = swReg || (await ensureServiceWorker());
    if (!reg || !reg.showNotification) return false;
    if (localStorage.getItem(LS_NOTIFY) === '0') return false;
    if (Notification.permission !== 'granted') return false;
    const convId = payload.conversation_id;
    await reg.showNotification(payload.sender || 'Aird', {
      body: payload.preview || 'New message',
      icon: '/static/img/pwa-icon-192.png',
      badge: '/static/img/pwa-icon-192.png',
      tag: payload.message_id ? `aird-msg-${payload.message_id}` : `aird-chat-${convId}-${Date.now()}`,
      renotify: true,
      data: {
        url: `/chat?c=${encodeURIComponent(convId || '')}`,
        conversation_id: convId,
      },
    });
    return true;
  }

  function showPushBanner() {
    if (qs('airdPushBanner')) return;
    const bar = document.createElement('div');
    bar.id = 'airdPushBanner';
    bar.className = 'alert alert-info shadow-lg fixed bottom-4 inset-x-4 z-50 max-w-md mx-auto';
    bar.innerHTML = `
      <span class="text-sm">Turn on chat notifications for this app.</span>
      <div class="flex gap-2">
        <button type="button" class="btn btn-primary btn-sm" data-enable>Enable</button>
        <button type="button" class="btn btn-ghost btn-sm" data-dismiss>Not now</button>
      </div>`;
    document.body.appendChild(bar);
    bar.querySelector('[data-enable]').addEventListener('click', () => {
      subscribePush()
        .then(() => bar.remove())
        .catch(() => bar.remove());
    });
    bar.querySelector('[data-dismiss]').addEventListener('click', () => {
      localStorage.setItem(LS_NOTIFY, '0');
      bar.remove();
    });
  }

  function ensureInstalledPush() {
    if (!isStandalone()) return;
    if (document.documentElement.dataset.airdUser !== '1') return;
    if (localStorage.getItem(LS_NOTIFY) === '0') return;
    if (!('Notification' in globalThis)) return;
    if (Notification.permission === 'granted') {
      void subscribePush().catch((err) => console.debug('installed push subscribe', err));
      return;
    }
    if (Notification.permission === 'default') showPushBanner();
  }

  const UPDATE_MS = 30 * 60 * 1000;
  let lastCheck = 0;
  let updateTimer = 0;
  let reloadArmed = false;
  let reloading = false;
  let lastManifest = null;

  function pageBuild() {
    return document.querySelector('meta[name="aird-build"]')?.content || '';
  }

  function workBusy() {
    if (globalThis.AirdTransferTracker?.hasActiveWork?.()) return true;
    if (document.documentElement.dataset.airdCall === '1') return true;
    if (document.documentElement.dataset.airdP2p === '1') return true;
    return false;
  }

  function reloadOnce() {
    if (reloading) return;
    reloading = true;
    location.reload();
  }

  function postWarm(data) {
    if (!data) return;
    lastManifest = data;
    const controller = navigator.serviceWorker?.controller;
    if (!controller) return;
    controller.postMessage({
      type: 'aird-warm',
      build: data.build || '',
      files: data.files || {},
      fonts: data.fonts || {},
      urls: data.warm || [],
      prune: true,
    });
  }

  function tryApply() {
    if (!reloadArmed || reloading) return;
    if (workBusy()) {
      setTimeout(tryApply, 5000);
      return;
    }
    const waiting = swReg && swReg.waiting;
    if (waiting) {
      waiting.postMessage({ type: 'aird-skip-waiting' });
      setTimeout(reloadOnce, 1500);
      return;
    }
    reloadOnce();
  }

  function armReload() {
    reloadArmed = true;
    tryApply();
  }

  function scheduleUpdate() {
    if (updateTimer) clearTimeout(updateTimer);
    updateTimer = 0;
    if (document.hidden || reloadArmed) return;
    const wait = Math.max(1000, UPDATE_MS - (Date.now() - lastCheck));
    updateTimer = setTimeout(() => { void checkForUpdate(); }, wait);
  }

  async function checkForUpdate() {
    lastCheck = Date.now();
    const reg = await ensureServiceWorker();
    try { await reg?.update(); } catch { /* offline or unsupported */ }
    let data = null;
    try {
      const res = await fetch('/api/static-manifest', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (res.ok) data = await res.json();
    } catch { /* offline */ }
    const local = pageBuild();
    const buildMoved = Boolean(data && data.build && local && data.build !== local);
    const waiting = Boolean((reg || swReg)?.waiting);
    if (buildMoved || waiting) {
      const stamp = (data && data.build) || 'waiting';
      try {
        if (sessionStorage.getItem('aird.swReload') === stamp) {
          postWarm(data);
          scheduleUpdate();
          return;
        }
        sessionStorage.setItem('aird.swReload', stamp);
      } catch { /* private mode */ }
      armReload();
      return;
    }
    postWarm(data);
    scheduleUpdate();
  }

  function onVisibility() {
    if (document.hidden) {
      if (updateTimer) clearTimeout(updateTimer);
      updateTimer = 0;
      return;
    }
    if (reloadArmed) {
      tryApply();
      return;
    }
    if (!lastCheck || Date.now() - lastCheck >= UPDATE_MS) void checkForUpdate();
    else scheduleUpdate();
  }

  function startUpdateWatch() {
    document.addEventListener('visibilitychange', onVisibility);
    navigator.serviceWorker?.addEventListener('controllerchange', () => {
      if (reloadArmed) reloadOnce();
      else postWarm(lastManifest);
    });
    if (document.hidden) return;
    const run = () => { void checkForUpdate(); };
    if ('requestIdleCallback' in globalThis) requestIdleCallback(run, { timeout: 2000 });
    else setTimeout(run, 400);
  }

  function boot() {
    const btn = qs('airdPwaInstallBtn');
    if (btn) {
      btn.addEventListener('click', () => { void onInstallClick().catch(() => {}); });
    }

    globalThis.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      updateInstallButton();
      // Auto-prompt push after install when user already opted into browser notify
      if (localStorage.getItem(LS_NOTIFY) !== '0') {
        subscribePush().catch((err) => console.debug('post-install push subscribe', err));
      }
    });

    navigator.serviceWorker?.addEventListener('message', (ev) => {
      const data = ev.data || {};
      if (data.type === 'aird-navigate' && data.url) {
        location.href = data.url;
      }
    });

    document.addEventListener('submit', (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      let path = '';
      try {
        path = new URL(form.action, globalThis.location.href).pathname;
      } catch {
        return;
      }
      if (path !== '/logout' && path !== '/api/auth/logout') return;
      navigator.serviceWorker?.controller?.postMessage({ type: 'aird-clear-pages' });
    });

    updateInstallButton();
    ensureInstalledPush();
    startUpdateWatch();
    void ensureServiceWorker().then((reg) => {
      if (!reg) return;
      // Re-sync subscription if permission already granted
      if (
        localStorage.getItem(LS_NOTIFY) !== '0'
        && Notification.permission === 'granted'
        && document.documentElement.dataset.airdUser === '1'
      ) {
        return subscribePush();
      }
      return undefined;
    }).catch((err) => console.debug('push resync', err));
  }

  globalThis.AirdPwa = {
    ensureServiceWorker,
    subscribePush,
    unsubscribePush,
    showViaServiceWorker,
    isStandalone,
    isIos,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
