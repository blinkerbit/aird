/**
 * Enhanced Secure Chat. Keys and plaintext live in sessionStorage for this tab only.
 * The server relays ciphertext and keeps no copy of either.
 */
import {
  b64encode as b64,
  b64decode as unb64,
  ecdhImportPublic as importPublic,
  ecdhImportPrivate as importPrivate,
  ecdhGenerateKey as freshKey,
  ecdhDeriveAesKey,
  ecdsaVerify,
} from './core/chat-crypto.js';
import { escapeHtml as esc } from './core/dom-safe.js';

(function (global) {
  'use strict';

  const STORE = 'aird-enhanced-secure-v1';
  const INFO = new TextEncoder().encode('aird-enhanced-secure-chat-v1');
  const MAX_FILE_BYTES = 3 * 1024 * 1024;
  const MAX_SEND_BYTES = 5 * 1024 * 1024;

  const rooms = new Map();
  /** Inbound ciphertext held until the room AES key is derived (rejoin race). */
  const pendingInbound = new Map();
  let viewing = null;
  let draftPeer = null;

  function loadStore() {
    try {
      const raw = global.sessionStorage.getItem(STORE);
      const rows = raw ? JSON.parse(raw) : [];
      return Array.isArray(rows) ? rows : [];
    } catch (_) {
      return [];
    }
  }

  function saveStore() {
    const rows = [...rooms.values()].map((room) => ({
      roomId: room.roomId,
      peer: room.peer,
      publicJwk: room.publicJwk,
      privateJwk: room.privateJwk,
      messages: (room.messages || []).slice(-400).map((message) => ({
        id: message.id,
        mine: !!message.mine,
        text: message.text || '',
        attachments: (message.attachments || []).map((file) => ({
          n: file.n,
          m: file.m,
          b: file.b,
        })).filter((file) => file.b),
        at: message.at,
        status: message.status || '',
      })),
      open: !!room.open,
      requested: !!room.requested,
      inviterEpk: room.inviterEpk || null,
      unread: Number(room.unread || 0),
    }));
    try {
      global.sessionStorage.setItem(STORE, JSON.stringify(rows));
    } catch (_) { /* tab storage full: keep the in-memory copy */ }
  }

  function revokeMsgMedia(message) {
    for (const file of message?.attachments || []) {
      if (file.url) URL.revokeObjectURL(file.url);
      delete file.url;
    }
  }

  function revokeRoomMedia(room) {
    for (const message of room?.messages || []) revokeMsgMedia(message);
  }

  function attachmentsFromStored(stored) {
    if (!Array.isArray(stored)) return [];
    return stored.map((row) => {
      if (!row?.b) return { ...row, url: '' };
      const bytes = unb64(row.b);
      const blob = new Blob([bytes], { type: row.m || 'application/octet-stream' });
      return { ...row, url: URL.createObjectURL(blob) };
    });
  }

  function parsePayload(text) {
    const raw = String(text || '');
    try {
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && (data.t != null || data.a)) {
        return {
          text: String(data.t || ''),
          stored: Array.isArray(data.a) ? data.a : [],
        };
      }
    } catch (_) { /* plain text */ }
    return { text: raw, stored: [] };
  }

  function packPayload(text, stored) {
    const body = String(text || '');
    if (!stored?.length) return body;
    return JSON.stringify({ t: body, a: stored });
  }

  async function fileToStored(file) {
    if (!file || !file.size) throw new Error('No file to attach.');
    if (file.size > MAX_FILE_BYTES) {
      throw new Error('Each file can be up to 3 MB in Enhanced Secure Chat.');
    }
    const buf = await file.arrayBuffer();
    return {
      n: file.name || 'file',
      m: file.type || 'application/octet-stream',
      b: b64(new Uint8Array(buf)),
    };
  }

  function wipe(roomId) {
    const room = rooms.get(roomId);
    if (room) revokeRoomMedia(room);
    rooms.delete(roomId);
    pendingInbound.delete(roomId);
    saveStore();
    if (viewing === roomId) {
      viewing = null;
      paintEnded();
    }
    global.AirdChatPage?.refreshList?.();
  }

  function epkText(roomId, epk) {
    return `${roomId}\n${epk?.x || ''}\n${epk?.y || ''}`;
  }

  async function signEpk(roomId, epk) {
    const e2e = global.AirdChatE2E;
    if (!e2e?.signText) throw new Error('Encryption keys are not ready on this device');
    return e2e.signText(epkText(roomId, epk));
  }

  async function fetchPeerIdentity(peer) {
    const res = await fetch(
      `/api/chat/e2e/keys?users=${encodeURIComponent(peer)}&_=${Date.now()}`,
      {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      },
    );
    if (!res.ok) return null;
    const body = await res.json();
    const jwk = body?.keys?.[peer];
    if (!jwk?.x || !jwk?.y) return null;
    return jwk;
  }

  async function verifyEpk(peer, roomId, epk, sig) {
    if (!peer || !epk?.x || !sig) return false;
    const pinKey = `aird-identity-pin:${peer}`;
    const tryVerify = async (clearPin) => {
      if (clearPin) {
        try { sessionStorage.removeItem(pinKey); } catch (_) { /* */ }
      }
      const pinned = sessionStorage.getItem(pinKey);
      const jwk = await fetchPeerIdentity(peer);
      if (!jwk) return false;
      const finger = `${jwk.x}.${jwk.y}`;
      if (pinned && pinned !== finger) return false;
      const ok = await ecdsaVerify(jwk, new TextEncoder().encode(epkText(roomId, epk)), sig);
      if (ok) {
        try { sessionStorage.setItem(pinKey, finger); } catch (_) { /* */ }
      }
      return ok;
    };
    if (await tryVerify(false)) return true;
    // Stale pin or rotated publish — common after PWA reinstall / key restore.
    return tryVerify(true);
  }

  function failUser(message) {
    const text = String(message || 'Enhanced Secure Chat failed');
    status(text);
    // List view may hide the status strip; surface it for PWA / Accept failures.
    try { global.alert(text); } catch (_) { /* */ }
  }

  async function derive(room, theirPub) {
    if (!room?.privateKey || !theirPub) return;
    const pub = await importPublic(theirPub);
    room.aes = await ecdhDeriveAesKey(room.privateKey, pub, room.roomId, INFO);
    room.open = true;
    saveStore();
  }

  function status(text) {
    const el = document.getElementById('chatE2eStatus');
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = text;
  }

  function paintEnded() {
    const header = document.getElementById('chatThreadHeader');
    const messages = document.getElementById('chatMessages');
    document.getElementById('chatComposer')?.classList.add('hidden');
    if (header) {
      header.innerHTML = '<div class="chat-empty chat-empty--head"><p>Enhanced Secure Chat ended</p></div>';
    }
    if (messages) {
      messages.innerHTML = '<div class="chat-empty"><p>This Enhanced Secure Chat is gone from this browser.</p></div>';
    }
    status('');
    global.AirdChatPage?.leaveEnhancedSecure?.();
  }

  function paint(room) {
    const header = document.getElementById('chatThreadHeader');
    const messages = document.getElementById('chatMessages');
    const composer = document.getElementById('chatComposer');
    if (!room || !header || !messages) return;
    composer?.classList.toggle('hidden', !!room.requested);
    const state = room.requested
      ? `${room.peer} requested an Enhanced Secure Chat`
      : (room.open ? 'Enhanced Secure Chat · live while you are both here' : `Waiting for ${room.peer} to accept`);
    header.innerHTML = `<button type="button" class="chat-back" id="chatEnhancedBack" aria-label="Back to conversations"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg></button><div class="chat-thread-head-main"><div class="chat-thread-title">${esc(room.peer)} <span class="chat-enhanced-lock" title="Enhanced Secure Chat">⏱</span></div><div class="chat-thread-sub">${esc(state)}</div></div><div class="chat-thread-actions"><button type="button" id="chatEnhancedEnd" class="chat-enhanced-end">${room.requested ? 'Decline' : 'End'}</button></div>`;
    document.getElementById('chatEnhancedBack')?.addEventListener('click', () => {
      global.AirdChatPage?.showList?.();
    });
    document.getElementById('chatEnhancedEnd')?.addEventListener('click', () => (
      room.requested ? decline(room.roomId) : end(room.roomId)
    ));
    const banner = '<div class="chat-enhanced-banner">Enhanced Secure Chat exists only in this browser tab. Messages and shared photos or files are removed when the chat ends. The server relays encrypted data only while you are both online.</div>';

    function msgHtml(m) {
      const text = m.text
        ? `<div class="aird-chat-bubble-body">${esc(m.text)}</div>`
        : '';
      const files = (m.attachments || []).map((file) => {
        if (String(file.m || '').startsWith('image/') && file.url) {
          return `<img class="chat-enhanced-img" src="${esc(file.url)}" alt="" draggable="false" decoding="async">`;
        }
        if (file.n) {
          return `<span class="chat-enhanced-file">${esc(file.n)}</span>`;
        }
        return '';
      }).join('');
      return `<div class="chat-msg-row ${m.mine ? 'chat-msg-row--mine' : 'chat-msg-row--theirs'}"><div class="chat-msg-stack"><div class="aird-chat-bubble ${m.mine ? 'aird-chat-bubble--mine' : 'aird-chat-bubble--theirs'}">${text}${files}</div>${m.mine && m.status ? `<div class="chat-seen">${m.status === 'seen' ? 'Decrypted &amp; seen' : 'Decrypted'}</div>` : ''}</div></div>`;
    }
    const body = (room.messages || []).map(msgHtml).join('');
    const request = room.requested
      ? `<div class="chat-enhanced-request"><p>${esc(room.peer)} wants to start an Enhanced Secure Chat.</p><div><button type="button" id="chatEnhancedAccept" class="btn btn-primary btn-sm">Accept</button><button type="button" id="chatEnhancedDecline" class="btn btn-ghost btn-sm">Decline</button></div></div>`
      : '';
    messages.innerHTML = banner + request + (body || (room.requested ? '' : '<div class="chat-empty"><p>No messages yet</p></div>'));
    messages.querySelectorAll('.chat-enhanced-img').forEach((img) => {
      img.addEventListener('dragstart', (e) => e.preventDefault());
    });
    document.getElementById('chatEnhancedAccept')?.addEventListener('click', () => {
      accept(room.roomId).catch((err) => failUser(err?.message || 'Could not accept'));
    });
    document.getElementById('chatEnhancedDecline')?.addEventListener('click', () => decline(room.roomId));
    messages.scrollTop = messages.scrollHeight;
    const editor = document.getElementById('chatEditor');
    if (editor) editor.dataset.placeholder = room.open ? 'Enhanced secure message…' : `Waiting for ${room.peer}…`;
    status(room.requested
      ? `${room.peer} requested an Enhanced Secure Chat. Accept it to exchange temporary keys.`
      : (room.open ? '' : `Waiting for ${room.peer} to accept. The room closes if either of you leaves.`));
  }

  function acknowledgeSeen(room) {
    if (!room || document.visibilityState !== 'visible') return false;
    let changed = false;
    for (const message of room.messages || []) {
      if (message.mine || message.status !== 'decrypted' || !message.id) continue;
      global.AirdChatWS?.send({
        type: 'enhanced_receipt',
        room_id: room.roomId,
        message_id: message.id,
        status: 'seen',
      });
      message.status = 'seen';
      changed = true;
    }
    if (changed) room.unread = 0;
    return changed;
  }

  function show(roomId) {
    const room = rooms.get(roomId);
    if (!room) return;
    viewing = roomId;
    room.unread = 0;
    acknowledgeSeen(room);
    saveStore();
    global.AirdChatPage?.enterEnhancedSecure?.();
    paint(room);
    global.AirdChatPage?.refreshList?.();
  }

  function closeView() {
    viewing = null;
    clearTyping();
    const editor = document.getElementById('chatEditor');
    if (editor) editor.dataset.placeholder = 'Write a message…';
    status('');
    global.AirdChatPage?.leaveEnhancedSecure?.();
  }

  function listHtml() {
    return [...rooms.values()].map((room) => {
      const active = room.roomId === viewing ? ' active' : '';
      const preview = room.requested
        ? 'Enhanced Secure Chat request'
        : (room.open ? 'Enhanced Secure Chat' : 'Waiting for acceptance…');
      const actions = room.requested
        ? `<span class="chat-enhanced-list-actions"><button type="button" data-enhanced-accept="${esc(room.roomId)}">Accept</button><button type="button" data-enhanced-decline="${esc(room.roomId)}">Decline</button></span>`
        : '';
      const unread = room.unread
        ? `<span class="badge badge-primary badge-xs">${room.unread}</span>`
        : '';
      return `<li class="chat-enhanced-row"><a href="#" class="chat-conv-item chat-enhanced-item${active}" data-enhanced-room="${esc(room.roomId)}"><span class="chat-conv-main"><span class="chat-conv-top"><span class="chat-conv-name">${esc(room.peer)} <span class="chat-enhanced-lock">⏱</span></span>${unread}</span><span class="chat-conv-preview">${preview}</span></span></a>${actions}</li>`;
    }).join('');
  }

  async function remember(peer, keys) {
    draftPeer = { peer, ...keys };
  }

  function takeDraft(peer) {
    if (!draftPeer || draftPeer.peer !== peer) return null;
    const draft = draftPeer;
    draftPeer = null;
    return draft;
  }

  async function ensureWs() {
    try { global.AirdChatWS?.wake?.('enhanced'); } catch (_) { /* */ }
    if (global.AirdChatWS?.isOpen()) return true;
    if (typeof global.AirdChatWS?.whenOpen === 'function') {
      return global.AirdChatWS.whenOpen(15000);
    }
    global.AirdChatWS?.connect?.();
    global.AirdChatWS?.reconnect?.();
    if (typeof global.AirdChatWS?.whenOpen === 'function') {
      return global.AirdChatWS.whenOpen(15000);
    }
    return !!global.AirdChatWS?.isOpen?.();
  }

  async function ensureE2e() {
    const e2e = global.AirdChatE2E;
    if (!e2e) {
      throw new Error('Encryption keys are not loaded yet. Open Chat and try again.');
    }
    const me = global.__AIRD_CHAT_USER__ || '';
    if (!me || typeof e2e.init !== 'function') {
      throw new Error('Encryption keys are not ready on this device');
    }
    if (!e2e.ready?.()) {
      await e2e.init(me);
    }
    if (!e2e.ready?.()) {
      throw new Error('Encryption keys are not ready on this device. Restore a key backup from the lock icon.');
    }
    try {
      await e2e.publishIdentity?.();
    } catch (err) {
      console.debug('enhanced publish identity failed', err);
      throw new Error('Could not publish your encryption key. Check your connection and try again.');
    }
  }

  async function start(peer) {
    const name = String(peer || '').trim();
    if (!name) return;
    if (!await ensureWs()) {
      failUser('Chat connection is not open. Keep the app online and try again.');
      return;
    }
    try {
      await ensureE2e();
    } catch (err) {
      failUser(err.message || 'Encryption keys are not ready');
      return;
    }
    const existing = [...rooms.values()].find((room) => room.peer === name);
    if (existing) {
      if (!existing.requested && !await sendJoin(existing)) {
        failUser('Chat connection is not open. Keep the app online and try again.');
        return;
      }
      global.AirdChatPage?.refreshList?.();
      show(existing.roomId);
      return;
    }
    const keys = await freshKey();
    await remember(name, keys);
    if (!global.AirdChatWS?.send({ type: 'enhanced_invite', peer: name })) {
      draftPeer = null;
      failUser('Chat connection is not open. Keep the app online and try again.');
    }
  }

  function end(roomId) {
    const id = roomId || viewing;
    const room = id ? rooms.get(id) : null;
    if (!room) return;
    global.AirdChatWS?.send({ type: 'enhanced_close', room_id: room.roomId });
    wipe(room.roomId);
  }

  async function accept(roomId) {
    const room = rooms.get(roomId);
    if (!room?.requested) {
      failUser('That Enhanced Secure Chat invite is no longer available. Ask them to send a new one.');
      return;
    }
    status('Accepting Enhanced Secure Chat…');
    if (!await ensureWs()) {
      failUser('Chat connection is not open. Open Chat in the app (PWA) and accept again while online.');
      return;
    }
    try {
      await ensureE2e();
    } catch (err) {
      failUser(err.message || 'Encryption keys are not ready');
      return;
    }
    const keys = await freshKey();
    room.publicJwk = keys.publicJwk;
    room.privateJwk = keys.privateJwk;
    room.privateKey = keys.privateKey;
    room.requested = false;
    saveStore();
    if (!await sendJoin(room)) {
      room.requested = true;
      saveStore();
      failUser('Could not join the secure chat. Stay online and tap Accept again.');
      return;
    }
    show(room.roomId);
    status(`Waiting for ${room.peer} to finish key exchange…`);
  }

  function decline(roomId) {
    const room = rooms.get(roomId);
    if (!room) return;
    global.AirdChatWS?.send({ type: 'enhanced_close', room_id: room.roomId });
    wipe(room.roomId);
  }

  async function encryptAndSend(room, plain) {
    const messageId = b64(crypto.getRandomValues(new Uint8Array(18)))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      room.aes,
      new TextEncoder().encode(plain),
    );
    if (!await ensureWs()) throw new Error('Chat connection is not open');
    if (!global.AirdChatWS?.send({
      type: 'enhanced_msg',
      room_id: room.roomId,
      message_id: messageId,
      v: 1,
      iv: b64(iv),
      ct: b64(ct),
    })) {
      throw new Error('Chat connection is not open');
    }
    return messageId;
  }

  async function sendMessage({ text = '', files = [] } = {}) {
    const room = viewing ? rooms.get(viewing) : null;
    const caption = String(text || '').trim();
    const list = Array.isArray(files) ? files.filter(Boolean) : [];
    if (!room || (!caption && !list.length)) return;
    if (!room.open || !room.aes) throw new Error(`Waiting for ${room.peer}`);
    const stored = [];
    let total = 0;
    for (const file of list) {
      const row = await fileToStored(file);
      total += file.size || 0;
      if (total > MAX_SEND_BYTES) throw new Error('Up to 5 MB of attachments per message in Enhanced Secure Chat.');
      stored.push(row);
    }
    const plain = packPayload(caption, stored);
    const messageId = await encryptAndSend(room, plain);
    room.messages.push({
      id: messageId,
      mine: true,
      text: caption,
      attachments: attachmentsFromStored(stored),
      at: Date.now(),
      status: '',
    });
    saveStore();
    paint(room);
  }

  async function sendText(text) {
    await sendMessage({ text });
  }

  async function ensureRoom(roomId, peer) {
    let room = rooms.get(roomId);
    if (room) return room;
    const draft = takeDraft(peer);
    const keys = draft || await freshKey();
    room = {
      roomId,
      peer,
      publicJwk: keys.publicJwk,
      privateJwk: keys.privateJwk,
      privateKey: keys.privateKey || await importPrivate(keys.privateJwk),
      messages: [],
      open: false,
      requested: false,
    };
    rooms.set(roomId, room);
    saveStore();
    return room;
  }

  async function onRequest(msg) {
    if (!msg?.room_id || !msg?.from) return;
    let room = rooms.get(msg.room_id);
    if (!room) {
      room = {
        roomId: msg.room_id,
        peer: msg.from,
        publicJwk: null,
        privateJwk: null,
        privateKey: null,
        inviterEpk: msg.epk || null,
        inviterSig: msg.sig || null,
        messages: [],
        open: false,
        requested: true,
        unread: 1,
      };
      rooms.set(room.roomId, room);
      saveStore();
      global.AirdChatPage?.refreshList?.();
      if (viewing === room.roomId) paint(room);
      return;
    }
    // Duplicate invite frames (rejoin / wake) — update keys quietly, no spam.
    const same =
      room.requested
      && (!msg.epk || room.inviterEpk?.x === msg.epk?.x)
      && (!msg.sig || room.inviterSig === msg.sig);
    room.requested = true;
    room.open = false;
    if (msg.epk) room.inviterEpk = msg.epk;
    if (msg.sig) room.inviterSig = msg.sig;
    if (!same) {
      saveStore();
      global.AirdChatPage?.refreshList?.();
      if (viewing === room.roomId) paint(room);
    }
  }

  async function sendJoin(room) {
    if (!await ensureWs()) return false;
    await ensureE2e();
    const sig = await signEpk(room.roomId, room.publicJwk);
    return !!global.AirdChatWS?.send({
      type: 'enhanced_join',
      room_id: room.roomId,
      epk: room.publicJwk,
      sig,
    });
  }

  async function onRoom(msg) {
    const room = await ensureRoom(msg.room_id, msg.peer);
    room.open = false;
    if (room.publicJwk) room.requested = false;
    saveStore();
    if (room.publicJwk && !await sendJoin(room)) {
      status('Chat connection is not open');
      return;
    }
    global.AirdChatPage?.refreshList?.();
    if (viewing === room.roomId) paint(room);
  }

  async function flushPendingInbound(roomId) {
    const room = rooms.get(roomId);
    const queuedMsgs = pendingInbound.get(roomId);
    if (!room?.aes || !queuedMsgs?.length) return;
    pendingInbound.delete(roomId);
    for (const held of queuedMsgs) {
      await decryptInbound(room, held);
    }
  }

  async function onOpen(msg) {
    const room = await ensureRoom(msg.room_id, msg.peer);
    if (!msg.sig || !msg.epk) {
      failUser(`Secure chat with ${msg.peer || 'them'} is missing a signed key. Both of you should reopen Chat while online.`);
      return;
    }
    if (!await verifyEpk(msg.peer, msg.room_id, msg.epk, msg.sig)) {
      failUser(
        `Could not verify ${msg.peer || 'their'} encryption key. Ask them to open Chat once (so their key publishes), or restore a key backup from the lock icon, then start a new Enhanced Secure Chat.`,
      );
      return;
    }
    await derive(room, msg.epk);
    await flushPendingInbound(room.roomId);
    if (viewing === room.roomId) paint(room);
    global.AirdChatPage?.refreshList?.();
    status(`Enhanced Secure Chat with ${room.peer} is ready`);
  }

  async function decryptInbound(room, msg) {
    if (!room?.aes || !msg?.message_id) return;
    if (room.messages?.some((item) => item.id === msg.message_id)) return;
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: unb64(msg.iv) },
        room.aes,
        unb64(msg.ct),
      );
      const decoded = new TextDecoder().decode(plain);
      const parsed = parsePayload(decoded);
      room.messages.push({
        id: msg.message_id,
        mine: false,
        text: parsed.text,
        attachments: attachmentsFromStored(parsed.stored),
        at: Date.now(),
        status: 'decrypted',
      });
      global.AirdChatWS?.send({
        type: 'enhanced_receipt',
        room_id: room.roomId,
        message_id: msg.message_id,
        status: 'decrypted',
      });
      if (viewing === room.roomId && document.visibilityState === 'visible') {
        global.AirdChatWS?.send({
          type: 'enhanced_receipt',
          room_id: room.roomId,
          message_id: msg.message_id,
          status: 'seen',
        });
        room.messages[room.messages.length - 1].status = 'seen';
      } else {
        room.unread = Number(room.unread || 0) + 1;
      }
      saveStore();
      if (viewing === room.roomId) paint(room);
      global.AirdChatPage?.refreshList?.();
    } catch (_) {
      status('Could not decrypt an Enhanced Secure Chat message');
    }
  }

  async function onMsg(msg) {
    const roomId = msg.room_id;
    const room = rooms.get(roomId);
    if (!room?.aes) {
      const held = pendingInbound.get(roomId) || [];
      if (!held.some((item) => item.message_id === msg.message_id)) {
        held.push(msg);
        pendingInbound.set(roomId, held);
      }
      if (room?.publicJwk && !room.requested) {
        sendJoin(room).catch(() => {});
      }
      return;
    }
    await decryptInbound(room, msg);
  }

  function onReceipt(msg) {
    const room = rooms.get(msg.room_id);
    const message = room?.messages?.find((item) => item.mine && item.id === msg.message_id);
    if (!message) return;
    if (msg.status === 'seen' || !message.status) message.status = msg.status;
    saveStore();
    if (viewing === room.roomId) paint(room);
  }

  let typingTimer = null;

  function clearTyping() {
    const el = document.getElementById('chatTypingStatus');
    if (el) {
      el.textContent = '';
      el.hidden = true;
      el.classList.add('hidden');
    }
    if (typingTimer) {
      clearTimeout(typingTimer);
      typingTimer = null;
    }
  }

  function onTyping(msg) {
    if (!msg?.room_id || viewing !== msg.room_id) return;
    const room = rooms.get(msg.room_id);
    const who = room?.peer || msg.from || 'They';
    const el = document.getElementById('chatTypingStatus');
    if (!el) return;
    el.textContent = `${who} is typing…`;
    el.hidden = false;
    el.classList.remove('hidden');
    if (typingTimer) clearTimeout(typingTimer);
    typingTimer = setTimeout(clearTyping, 1600);
  }

  function rejoin() {
    rooms.forEach((room) => {
      if (room.requested || !room.publicJwk) return;
      sendJoin(room).catch(() => {});
    });
  }

  let ready = false;
  const queued = [];

  async function handle(msg) {
    if (!msg || !msg.type) return;
    try {
      if (msg.type === 'enhanced_request') await onRequest(msg);
      else if (msg.type === 'enhanced_room') await onRoom(msg);
      else if (msg.type === 'enhanced_open') await onOpen(msg);
      else if (msg.type === 'enhanced_msg') await onMsg(msg);
      else if (msg.type === 'enhanced_receipt') onReceipt(msg);
      else if (msg.type === 'enhanced_typing') onTyping(msg);
      else if (msg.type === 'enhanced_ended') {
        clearTyping();
        wipe(msg.room_id);
      }
      else if (msg.type === 'enhanced_error') status(msg.message || 'Enhanced Secure Chat failed');
      else if (msg.type === 'chat_ws_open') rejoin();
    } catch (err) {
      status(err.message || 'Enhanced Secure Chat failed');
    }
  }

  function onEvent(msg) {
    if (!ready) {
      queued.push(msg);
      return;
    }
    handle(msg).catch((err) => status(err.message || 'Enhanced Secure Chat failed'));
  }

  async function boot() {
    global.AirdChatWS?.subscribe(onEvent);
    for (const row of loadStore()) {
      if (!row?.roomId) continue;
      if (row.requested) {
        rooms.set(row.roomId, {
          ...row,
          messages: (Array.isArray(row.messages) ? row.messages : []).map((message) => ({
            ...message,
            attachments: attachmentsFromStored(message.attachments),
          })),
          privateKey: null,
          open: false,
        });
        continue;
      }
      if (!row.privateJwk) continue;
      try {
        rooms.set(row.roomId, {
          ...row,
          messages: (Array.isArray(row.messages) ? row.messages : []).map((message) => ({
            ...message,
            attachments: attachmentsFromStored(message.attachments),
          })),
          privateKey: await importPrivate(row.privateJwk),
          open: false,
        });
      } catch (_) { /* drop a corrupt tab entry */ }
    }
    ready = true;
    for (const msg of queued.splice(0)) await handle(msg);
    global.AirdChatWS?.connect();
    if (global.AirdChatWS?.isOpen()) rejoin();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !viewing) return;
      const room = rooms.get(viewing);
      if (!acknowledgeSeen(room)) return;
      saveStore();
      paint(room);
      global.AirdChatPage?.refreshList?.();
    });
    const messages = document.getElementById('chatMessages');
    messages?.addEventListener('contextmenu', (e) => {
      if (!viewing) return;
      if (e.target.closest('.chat-enhanced-img, .chat-enhanced-file')) e.preventDefault();
    });
    messages?.addEventListener('dragstart', (e) => {
      if (!viewing) return;
      if (e.target.closest('.chat-enhanced-img')) e.preventDefault();
    });
  }

  global.AirdEnhancedSecure = {
    start,
    end,
    accept,
    decline,
    show,
    closeView,
    viewing: () => viewing,
    sendText,
    sendMessage,
    listHtml,
  };

  if (global.document.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', () => { boot().catch(() => {}); });
  } else {
    boot().catch(() => {});
  }
})(window);
