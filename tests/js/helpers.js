import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import { apiFetch } from '/static/js/core/http.js';
import { escapeCssAttrValue, escapeHtml } from '/static/js/core/dom-safe.js';
import { saveBlob } from '/static/js/core/download.js';
import { formatBytes } from '/static/js/core/format.js';
import { chunkRangeCovered, isPauseError, isRetryableError } from '/static/js/core/net-utils.js';
import { getXSRFToken } from '/static/js/core/xsrf.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Mirror production: the transfer scripts run with the `AirdCore` helpers the
 * new app puts on the page first (preparePage in
 * web/src/lib/legacy/transfers/engine.ts), from the same core modules.
 */
export function ensureAirdCore() {
  if (!globalThis.AirdCore) {
    globalThis.AirdCore = {
      apiFetch,
      getXSRFToken,
      saveBlob,
      isRetryableError,
      isPauseError,
      chunkRangeCovered,
      formatBytes,
      escapeHtml,
      escapeCssAttrValue,
    };
  }
  return globalThis.AirdCore;
}

/** Evaluate a browser classic script (IIFE) into the current happy-dom global. */
export function loadClassicScript(relFromRepo) {
  ensureAirdCore();
  const code = fs.readFileSync(path.join(repoRoot, relFromRepo), 'utf8');
  // Scripts attach to globalThis / window; run in this realm.
  // eslint-disable-next-line no-new-func
  new Function(code)();
}

export function setVisibility(state) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

export function setOnline(online) {
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
  window.dispatchEvent(new Event(online ? 'online' : 'offline'));
}

/** Minimal XHR stub that completes successfully on send(). */
export function stubXHRSuccess({ status = 200, responseText = 'ok' } = {}) {
  class FakeXHR {
    constructor() {
      this.upload = { addEventListener: vi.fn() };
      this._listeners = new Map();
      this.status = 0;
      this.responseText = '';
      this.withCredentials = false;
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }

    open() {}

    setRequestHeader() {}

    abort() {
      this._emit('abort');
      this._emit('loadend');
    }

    send() {
      queueMicrotask(() => {
        this.status = status;
        this.responseText = responseText;
        this._emit('load');
        this._emit('loadend');
      });
    }

    _emit(type) {
      for (const fn of this._listeners.get(type) || []) fn();
    }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  return FakeXHR;
}
