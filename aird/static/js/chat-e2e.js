/**
 * Normal chat encryption. The private key and conversation keys are stored
 * in the user's Aird chat folder on the server and restored from there.
 */
import {
  b64encode as b64,
  b64decode as unb64,
  ecdhImportPublic as importPublic,
  ecdhImportPrivate as importPrivate,
  ecdhDeriveAesKey,
} from './core/chat-crypto.js';
import { apiFetch } from './core/http.js';

(function (global) {
  'use strict';

  const DB_NAME = 'aird-chat-e2e';
  const DB_VER = 1;
  const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
  const INFO = new TextEncoder().encode('aird-chat-e2e-v1');

  let dbPromise = null;
  let identity = null;
  let username = '';

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('identity')) db.createObjectStore('identity');
        if (!db.objectStoreNames.contains('convKeys')) db.createObjectStore('convKeys');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function idbGet(store, key) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  }

  function idbSet(store, key, value) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }));
  }

  async function exportJwk(key) {
    return crypto.subtle.exportKey('jwk', key);
  }

  async function fingerprint(jwk) {
    const raw = new TextEncoder().encode(`${jwk.x}.${jwk.y}`);
    const hash = await crypto.subtle.digest('SHA-256', raw);
    const encoded = b64(hash);
    let end = encoded.length;
    while (end > 0 && encoded[end - 1] === '=') end -= 1;
    return encoded.slice(0, end);
  }

  async function deriveWrapKey(priv, pub, convId) {
    return ecdhDeriveAesKey(priv, pub, convId, INFO);
  }

  async function loadOrCreateIdentity(user, api) {
    username = user;
    const stored = await idbGet('identity', user);
    if (stored?.privateJwk && stored?.publicJwk) {
      identity = {
        publicJwk: stored.publicJwk,
        privateKey: await importPrivate(stored.privateJwk),
        privateJwk: stored.privateJwk,
        kid: stored.kid || await fingerprint(stored.publicJwk),
      };
      return identity;
    }
    if (global.AirdChatKeyBackup?.tryRestoreFromConfiguredPath) {
      try {
        const restored = await global.AirdChatKeyBackup.tryRestoreFromConfiguredPath(user);
        if (restored) return identity;
      } catch (err) {
        console.debug('onedrive identity restore failed', err);
      }
    }
    const pair = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
    const publicJwk = await exportJwk(pair.publicKey);
    const privateJwk = await exportJwk(pair.privateKey);
    delete publicJwk.d;
    const kid = await fingerprint(publicJwk);
    await idbSet('identity', user, { publicJwk, privateJwk, kid });
    identity = { publicJwk, privateKey: pair.privateKey, privateJwk, kid };
    return identity;
  }

  async function persistIdentity(api) {
    if (!api || !identity) return;
    let remote = null;
    try {
      remote = (await api('/api/chat/e2e/identity'))?.backup || null;
    } catch (_) { /* keep the key this browser already has */ }
    // Always publish this browser's public key so Enhanced Secure signatures
    // verify. A mismatched remote backup means this device needs a restore;
    // skipping publish left invites broken on PWA / new profiles.
    if (!remote?.kid) {
      try {
        const bundle = await exportBackup();
        delete bundle.privateJwk;
        await api('/api/chat/e2e/identity', {
          method: 'PUT',
          body: JSON.stringify({ backup: bundle }),
        });
      } catch (err) {
        console.debug('chat e2e identity backup upload failed', err);
      }
    } else if (remote.kid !== identity.kid) {
      console.warn(
        'chat e2e: this browser key differs from the account backup; restore a key backup if normal chat decrypt fails',
      );
    }
    await publishIdentity(api);
  }

  async function publishIdentity(api) {
    if (!identity) return;
    await api('/api/chat/e2e/keys', {
      method: 'PUT',
      body: JSON.stringify({ public_jwk: identity.publicJwk }),
    });
  }

  async function wrapFor(rawKey, recipientPubJwk, convId) {
    const eph = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
    const theirPub = await importPublic(recipientPubJwk);
    const wrapKey = await deriveWrapKey(eph.privateKey, theirPub, convId);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, rawKey);
    const epk = await exportJwk(eph.publicKey);
    delete epk.d;
    return {
      v: 1,
      kid: await fingerprint(recipientPubJwk),
      epk: { kty: 'EC', crv: 'P-256', x: epk.x, y: epk.y },
      iv: b64(iv),
      ct: b64(ct),
    };
  }

  async function unwrapForMe(wrap, convId) {
    const ephPub = await importPublic(wrap.epk);
    const wrapKey = await deriveWrapKey(identity.privateKey, ephPub, convId);
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(wrap.iv) },
      wrapKey,
      unb64(wrap.ct),
    );
    return new Uint8Array(raw);
  }

  async function importAes(raw) {
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  function bytesEq(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let x = 0;
    for (let i = 0; i < a.length; i += 1) x |= a[i] ^ b[i];
    return x === 0;
  }

  function asBytes(raw) {
    if (!raw) return null;
    if (raw instanceof Uint8Array) return raw;
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    return new Uint8Array(raw);
  }

  const convCache = new Map();
  const convFallback = new Map();
  const inflight = new Map();
  const aesKeys = new Map();
  const aesInflight = new Map();

  async function loadConvRaw(convId) {
    const hit = convCache.get(convId);
    if (hit) return hit;
    const stored = await idbGet('convKeys', convId);
    if (stored) {
      convCache.set(convId, stored);
      return stored;
    }
    return null;
  }

  async function importAesCached(convId, raw) {
    const bytes = asBytes(raw);
    const hit = aesKeys.get(convId);
    if (hit && bytesEq(hit.raw, bytes)) return hit.key;
    const pending = aesInflight.get(convId);
    if (pending) return pending;
    const run = importAes(bytes).then((key) => {
      aesKeys.set(convId, { raw: bytes, key });
      if (aesInflight.get(convId) === run) aesInflight.delete(convId);
      return key;
    });
    aesInflight.set(convId, run);
    return run;
  }

  async function saveConvRaw(convId, raw) {
    const copy = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const prev = asBytes(convCache.get(convId));
    if (prev && bytesEq(prev, copy)) return;
    if (prev) {
      const list = convFallback.get(convId) || [];
      list.push(prev);
      convFallback.set(convId, list.slice(-4));
      aesKeys.delete(convId);
    }
    convCache.set(convId, copy);
    try {
      await idbSet('convKeys', convId, copy);
    } catch (err) {
      console.debug('conv key persist failed', err);
    }
  }

  function syncConversation(api, convId, memberNames) {
    const pending = inflight.get(convId);
    if (pending) return pending;
    const run = ensureConversationInner(api, convId, memberNames).finally(() => {
      if (inflight.get(convId) === run) inflight.delete(convId);
    });
    inflight.set(convId, run);
    return run;
  }

  async function ensureConversation(api, convId, memberNames) {
    try {
      const key = await syncConversation(api, convId, memberNames);
      if (key) return key;
    } catch (err) {
      console.debug('e2e sync failed', err);
    }
    const local = asBytes(await loadConvRaw(convId));
    if (local) return importAesCached(convId, local);
    return null;
  }

  async function ensureConversationInner(api, convId, memberNames) {
    api = api || defaultApi;
    if (!identity) throw new Error('E2E identity missing');
    const state = await api(`/api/chat/conversations/${encodeURIComponent(convId)}/e2e`);
    const wraps = state.wraps || {};
    const keys = state.keys || {};
    const local = asBytes(await loadConvRaw(convId));
    // End to end (docs/build-notes/e2ee-built-D.md): its keys live in lib/e2ee; this key only opens old messages.
    if (state.e2ee === 'e2e') return local ? importAesCached(convId, local) : null;
    let raw = null;
    if (state.conv_key) {
      try { raw = unb64(state.conv_key); } catch (_) { raw = null; }
    }
    const mine = wraps[username];
    if (!raw && mine) {
      try { raw = await unwrapForMe(mine, convId); } catch (_) { raw = null; }
    }
    if (!raw) raw = local;
    const hasExisting = Object.keys(wraps).length > 0 || !!state.conv_key;
    if (!raw) {
      if (hasExisting) return null;
      raw = crypto.getRandomValues(new Uint8Array(32));
    }
    if (!local || !bytesEq(local, raw)) await saveConvRaw(convId, raw);
    let wrapMatchesKey = !mine;
    if (mine && raw) {
      try {
        wrapMatchesKey = bytesEq(asBytes(await unwrapForMe(mine, convId)), raw);
      } catch (_) {
        wrapMatchesKey = false;
      }
    }
    const next = {};
    let changed = false;
    const names = memberNames && memberNames.length ? memberNames : Object.keys(keys);
    for (const name of names) {
      const pub = keys[name];
      if (!pub) continue;
      const kid = await fingerprint(pub);
      const existing = wraps[name];
      if (existing && existing.kid === kid && wrapMatchesKey) {
        next[name] = existing;
        continue;
      }
      next[name] = await wrapFor(raw, pub, convId);
      changed = true;
    }
    const convKey = b64(raw);
    if (!changed && state.conv_key === convKey) return importAes(raw);
    const body = { conv_key: convKey };
    if (Object.keys(next).length) body.wraps = next;
    await api(`/api/chat/conversations/${encodeURIComponent(convId)}/e2e`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    return importAes(raw);
  }

  function defaultApi(path, opts = {}) {
    const { _retry304, ...fetchOpts } = opts;
    const method = String(fetchOpts.method || 'GET').toUpperCase();
    let url = path;
    if (method === 'GET' && !/[?&]_=/.test(path)) {
      url = `${path}${path.includes('?') ? '&' : '?'}_=${Date.now()}`;
    }
    return apiFetch(url, {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        ...(fetchOpts.body && !(fetchOpts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      },
      ...fetchOpts,
    }).then(async (res) => {
      if (res.status === 304) {
        if (_retry304) throw new Error('HTTP 304');
        return defaultApi(path, { ...opts, _retry304: true });
      }
      const text = await res.text();
      let json = {};
      try { json = JSON.parse(text); } catch { json = { error: text }; }
      if (!res.ok) throw new Error(json.error || text || `HTTP ${res.status}`);
      return json;
    });
  }

  function requestKeyShare(convId) {
    if (!convId) return;
    global.AirdChatWS?.send({ type: 'chat_e2e_need_key', conversation_id: convId });
  }

  async function shareIfHaveKey(convId) {
    if (!identity || !convId) return false;
    const raw = await loadConvRaw(convId);
    if (!raw) return false;
    try {
      await ensureConversation(defaultApi, convId, []);
      return true;
    } catch (err) {
      console.debug('auto share conv key failed', err);
      return false;
    }
  }

  function onHubEvent(data) {
    if (data?.type === 'chat_e2e_need_key' && data.conversation_id && data.username !== username) {
      void shareIfHaveKey(data.conversation_id);
    }
  }

  // Once every chat of this person is end to end, the new app moves the old keys
  // into the chats' keyrings, deletes this store and leaves this mark
  // (web/src/apps/chat/e2ee/old-store.ts). Starting here then would make the
  // store again and publish a new key on every page load; the app starts the
  // engine itself (initE2E) when a plain chat needs it again.
  const OLD_STORE_GONE = 'aird.next.aird.chat.e2ee.oldStoreGone';

  function storeGoneFor(user) {
    try {
      return global.localStorage?.getItem(OLD_STORE_GONE) === JSON.stringify(user);
    } catch {
      return false;
    }
  }

  function bootBackground() {
    const user = global.__AIRD_CHAT_USER__;
    if (!user || !global.crypto?.subtle || storeGoneFor(user)) return;
    const start = async () => {
      try {
        await global.AirdChatE2E.init(user, defaultApi);
      } catch (err) {
        console.debug('e2e background init failed', err);
      }
      const WS = global.AirdChatWS;
      if (WS) {
        WS.subscribe(onHubEvent);
        WS.connect();
      }
    };
    void start();
  }

  async function aesFor(convId) {
    const raw = asBytes(await loadConvRaw(convId));
    if (!raw) throw new Error('No conversation key');
    return importAesCached(convId, raw);
  }

  async function encrypt(convId, plaintext) {
    const key = await aesFor(convId);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(plaintext || '');
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(convId) },
      key,
      data,
    );
    return { v: 1, iv: b64(iv), ct: b64(ct) };
  }

  async function decrypt(convId, payload) {
    if (!payload || payload.v !== 1) throw new Error('Bad payload');
    const iv = unb64(payload.iv);
    const ct = unb64(payload.ct);
    const ad = { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(convId) };
    const primary = asBytes(await loadConvRaw(convId));
    const extras = (convFallback.get(convId) || []).map(asBytes).filter(Boolean);
    const seen = [];
    const candidates = [primary, ...extras].filter((raw) => {
      if (!raw) return false;
      if (seen.some((s) => bytesEq(s, raw))) return false;
      seen.push(raw);
      return true;
    });
    let lastErr = new Error('No conversation key');
    for (let i = 0; i < candidates.length; i += 1) {
      try {
        const key = i === 0
          ? await importAesCached(convId, candidates[i])
          : await importAes(candidates[i]);
        const pt = await crypto.subtle.decrypt(ad, key, ct);
        return new TextDecoder().decode(pt);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }

  const ALLOWED = new Set(['P', 'BR', 'STRONG', 'B', 'EM', 'I', 'A', 'CODE']);

  function sanitizeHtml(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html || '');
    const walk = (node) => {
      [...node.childNodes].forEach((child) => {
        if (child.nodeType === 1) {
          if (!ALLOWED.has(child.tagName)) {
            const parent = child.parentNode;
            while (child.firstChild) parent.insertBefore(child.firstChild, child);
            parent.removeChild(child);
            return;
          }
          [...child.attributes].forEach((attr) => {
            const n = attr.name.toLowerCase();
            if (child.tagName === 'A' && (n === 'href' || n === 'title' || n === 'rel')) {
              if (n === 'href' && !/^(https?:|mailto:)/i.test(attr.value)) child.removeAttribute(attr.name);
              return;
            }
            child.removeAttribute(attr.name);
          });
          if (child.tagName === 'A') child.setAttribute('rel', 'noopener noreferrer');
          walk(child);
        } else if (child.nodeType === 8) {
          child.remove();
        }
      });
    };
    walk(tpl.content);
    return tpl.innerHTML;
  }

  function extractMentions(text, members) {
    const allowed = new Set(members || []);
    const found = [];
    const re = /@([A-Za-z0-9_.\-@]+)/g;
    let m;
    while ((m = re.exec(text || ''))) {
      if (allowed.has(m[1]) && !found.includes(m[1])) found.push(m[1]);
    }
    return found;
  }

  function backupFilename(user) {
    const safe = String(user || username || 'user').replace(/[^\w.-]+/g, '_');
    return `aird-chat-e2e-key-${safe}.json`;
  }

  // With end-to-end encryption on, the recovery kit replaces the key file (no passphrase-less export).
  function exportBlocked() {
    return global.__AIRD_E2EE_ON__ === true;
  }

  async function exportBackup() {
    if (exportBlocked()) {
      throw new Error('End-to-end encryption is on: your recovery kit replaces this key file.');
    }
    const user = username;
    if (!user) throw new Error('Not signed in');
    const stored = identity?.privateJwk
      ? { publicJwk: identity.publicJwk, privateJwk: identity.privateJwk, kid: identity.kid }
      : await idbGet('identity', user);
    if (!stored?.privateJwk) throw new Error('No encryption key on this device');
    return {
      v: 1,
      kind: 'aird-chat-e2e-identity',
      username: user,
      exported_at: new Date().toISOString(),
      publicJwk: stored.publicJwk,
      privateJwk: stored.privateJwk,
      kid: stored.kid || await fingerprint(stored.publicJwk),
    };
  }

  async function importBackup(bundle, user) {
    if (!bundle || bundle.kind !== 'aird-chat-e2e-identity' || bundle.v !== 1) {
      throw new Error('Invalid key backup file');
    }
    if (!bundle.publicJwk || !bundle.privateJwk || !bundle.kid) {
      throw new Error('Backup file is missing key material');
    }
    const owner = String(bundle.username || user || '').trim();
    if (!owner) throw new Error('Backup file has no username');
    if (user && owner !== user) {
      throw new Error(`This backup belongs to ${owner}, not ${user}`);
    }
    await idbSet('identity', owner, {
      publicJwk: bundle.publicJwk,
      privateJwk: bundle.privateJwk,
      kid: bundle.kid,
    });
    username = owner;
    identity = {
      publicJwk: bundle.publicJwk,
      privateKey: await importPrivate(bundle.privateJwk),
      privateJwk: bundle.privateJwk,
      kid: bundle.kid,
    };
    return identity;
  }

  async function hasStoredIdentity(user) {
    const stored = await idbGet('identity', user);
    return !!(stored?.privateJwk && stored?.publicJwk);
  }

  async function downloadBackup() {
    const bundle = await exportBackup();
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = backupFilename(bundle.username);
    a.click();
    URL.revokeObjectURL(url);
    try {
      localStorage.setItem('aird.chat.e2e.backupAt', bundle.exported_at);
    } catch (_) { /* */ }
    return bundle;
  }

  let identityPromise = null;

  global.AirdChatE2E = {
    init(user, api) {
      if (!user || !global.crypto?.subtle) {
        return Promise.reject(new Error('Web Crypto required for encrypted chat'));
      }
      if (identity && username === user) return Promise.resolve(identity.publicJwk);
      if (!identityPromise) {
        identityPromise = (async () => {
          await loadOrCreateIdentity(user, api || defaultApi);
          void persistIdentity(api || defaultApi).catch((err) => {
            console.warn('chat e2e persist', err);
            publishIdentity(api || defaultApi).catch(() => {});
          });
          return identity.publicJwk;
        })().catch((err) => {
          identityPromise = null;
          throw err;
        });
      }
      return identityPromise;
    },
    ensureConversation,
    syncConversation,
    warmKey: aesFor,
    requestKeyShare,
    hasConvKey: (convId) => convCache.has(convId),
    // The stored 32-byte key (a copy), or null: epoch 0 of the chat's end-to-end space (format §6.4).
    async rawKey(convId) {
      const raw = asBytes(await loadConvRaw(convId));
      return raw ? new Uint8Array(raw) : null;
    },
    encrypt,
    decrypt,
    sanitizeHtml,
    extractMentions,
    ready: () => !!identity,
    async signText(text) {
      if (!identity?.privateJwk) throw new Error('Encryption keys are not ready');
      const { ecdsaSign } = await import('./core/chat-crypto.js');
      return ecdsaSign(identity.privateJwk, new TextEncoder().encode(String(text)));
    },
    exportBackup,
    importBackup,
    hasStoredIdentity,
    downloadBackup,
    backupFilename,
    publishIdentity: (api) => publishIdentity(api || defaultApi),
  };

  if (global.document.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', bootBackground);
  } else {
    bootBackground();
  }
})(window);
