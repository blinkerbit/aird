/**
 * Sealed push text in the service worker (docs/e2ee-format.md §8 and §9,
 * docs/e2ee-api.md §2.6, docs/build-notes/e2ee-built-G.md "Service worker").
 *
 * sw.js loads this with importScripts and, for every push, calls
 *   data = await globalThis.airdE2EEPush.open(data)
 * When data.e2e is a sealed push {v:1, space, e, iv, ct}, it is opened with the
 * push key this device keeps in IndexedDB 'aird-e2ee' (store 'spaceKeys', key
 * '<space>|<e>', field 'push': a decrypt-only, non-extractable AES-GCM
 * CryptoKey that web/src/lib/e2ee stores), with
 *   aad = utf8('aird-e2ee/v1/push|' + space + '|' + e),
 *   plaintext = canon({title, body, url?}).
 * The answer is a copy of data with title, body (and sender/preview, which the
 * old payload shape uses) replaced by the opened text, and url when the opened
 * one is a path on this site. Anything that goes wrong (no database, no key for
 * that epoch on this device, a payload that doesn't open, a slow disk) gives
 * data back unchanged, so the server's general fallback ("Aird", "A list
 * reminder is due") shows instead. It never throws.
 *
 * It never creates the database: a page that hasn't turned encryption on has
 * none, and creating an empty one here would stop lib/e2ee from making its
 * stores later. indexedDB.databases() is asked first where it exists, and an
 * open that would create the database is aborted in onupgradeneeded.
 */
(function (scope) {
  'use strict';

  const DB_NAME = 'aird-e2ee';
  const STORE = 'spaceKeys';
  const LABEL = 'aird-e2ee/v1/';
  const SPACE_RE = /^[a-z][a-z0-9]{0,15}:[^\s]{1,400}$/;
  const B64U_RE = /^[A-Za-z0-9_-]+$/;
  const IV_BYTES = 12;
  const TAG_BYTES = 16;
  /** Payloads stay under 3 KB (format §8); anything bigger isn't one of ours. */
  const MAX_CT_CHARS = 4096;
  /** The push event waits on this; past it the fallback shows. */
  const OPEN_MS = 4000;
  const TITLE_MAX = 256;
  const BODY_MAX = 2048;

  function fromB64u(text) {
    const rest = text.length % 4;
    if (rest === 1) throw new Error('b64u');
    const pad = '='.repeat((4 - rest) % 4);
    const binary = scope.atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  }

  /** The sealed push, checked (format §8), or null. */
  function check(sealed) {
    if (!sealed || typeof sealed !== 'object' || Array.isArray(sealed)) return null;
    const { v, space, e, iv, ct } = sealed;
    if (v !== 1 || typeof space !== 'string' || !SPACE_RE.test(space)) return null;
    if (typeof e !== 'number' || !Number.isInteger(e) || e < 1 || e > 999999999) return null;
    if (typeof iv !== 'string' || typeof ct !== 'string' || !B64U_RE.test(iv) || !B64U_RE.test(ct)) return null;
    if (ct.length > MAX_CT_CHARS) return null;
    try {
      const ivBytes = fromB64u(iv);
      const ctBytes = fromB64u(ct);
      if (ivBytes.length !== IV_BYTES || ctBytes.length < TAG_BYTES) return null;
      return { space, e, iv: ivBytes, ct: ctBytes };
    } catch {
      return null;
    }
  }

  async function databaseExists() {
    const factory = scope.indexedDB;
    if (!factory) return false;
    if (typeof factory.databases !== 'function') return true; // can't tell: the open below won't create it
    try {
      const list = await factory.databases();
      return list.some((item) => item && item.name === DB_NAME);
    } catch {
      return true;
    }
  }

  function openDatabase() {
    return new Promise((resolve) => {
      let request;
      try {
        request = scope.indexedDB.open(DB_NAME);
      } catch {
        resolve(null);
        return;
      }
      request.onupgradeneeded = () => {
        // The database doesn't exist yet: leave it to lib/e2ee to make.
        try { request.transaction.abort(); } catch { /* already gone */ }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.close();
          resolve(null);
          return;
        }
        // A page upgrading the database later must not wait on this worker.
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        resolve(null);
      };
      request.onblocked = () => resolve(null);
    });
  }

  function readEntry(db, id) {
    return new Promise((resolve) => {
      try {
        const read = db.transaction(STORE, 'readonly').objectStore(STORE).get(id);
        read.onsuccess = () => resolve(read.result || null);
        read.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  function sitePath(value) {
    return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\') ? value : '';
  }

  function cut(text, max) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  /** The opened {title, body, url?}, or null. */
  async function openText(sealed) {
    const parts = check(sealed);
    if (!parts || !scope.crypto || !scope.crypto.subtle) return null;
    if (!(await databaseExists())) return null;
    const db = await openDatabase();
    if (!db) return null;
    try {
      const entry = await readEntry(db, `${parts.space}|${parts.e}`);
      const key = entry && entry.push;
      if (!key) return null;
      const aad = new TextEncoder().encode(`${LABEL}push|${parts.space}|${parts.e}`);
      const plain = await scope.crypto.subtle.decrypt({ name: 'AES-GCM', iv: parts.iv, additionalData: aad, tagLength: 128 }, key, parts.ct);
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
      if (!value || typeof value !== 'object' || typeof value.title !== 'string' || typeof value.body !== 'string') return null;
      const out = { title: cut(value.title, TITLE_MAX), body: cut(value.body, BODY_MAX) };
      const url = sitePath(value.url);
      if (url) out.url = url;
      return out;
    } catch {
      return null;
    } finally {
      try { db.close(); } catch { /* closed */ }
    }
  }

  function withTimeout(work, ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      work.then(
        (value) => { clearTimeout(timer); resolve(value); },
        () => { clearTimeout(timer); resolve(null); },
      );
    });
  }

  /** data with the sealed text opened in, or data unchanged (the fallback). */
  async function open(data, ms) {
    if (!data || typeof data !== 'object' || !data.e2e) return data;
    let opened = null;
    try {
      opened = await withTimeout(openText(data.e2e), typeof ms === 'number' ? ms : OPEN_MS);
    } catch {
      opened = null;
    }
    if (!opened) return data;
    const out = Object.assign({}, data, {
      title: opened.title || data.title,
      body: opened.body,
      e2eOpened: true,
    });
    if ('sender' in data) out.sender = opened.title || data.sender;
    if ('preview' in data) out.preview = opened.body;
    if (opened.url) out.url = opened.url;
    return out;
  }

  scope.airdE2EEPush = Object.freeze({ open, openText, check });
})(globalThis);
