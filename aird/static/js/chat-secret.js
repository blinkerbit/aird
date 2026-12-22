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
import { klipyMediaUrl, klipyPage } from './klipy-url.js';
import { armGif } from './gif-run.js';

(function (global) {
  'use strict';

  const STORE = 'aird-enhanced-secure-v2';
  const INFO = new TextEncoder().encode('aird-enhanced-secure-chat-v1');
  /**
   * Stream attachments as ~1 MB slices (under WS 12 MB / CT 8 MB caps).
   * Larger chunks + per-part acks keep multi-photo / ~1 GB sends from stalling.
   */
  const CHUNK_RAW_BYTES = 1024 * 1024;
  const INLINE_MAX_BYTES = 32 * 1024;
  const STORE_ATTACH_MAX_B = 2_800_000;
  /** Photos stay in this tab across refresh. Tab close drops the session, then the bytes. */
  const IMAGE_KEEP_MAX = 32 * 1024 * 1024;
  const MEDIA_DB = 'aird-enhanced-media';
  const MEDIA_STORE = 'files';
  const ALIVE_KEY = 'aird-enhanced-alive';
  const ALIVE_MS = 30_000;
  const MAX_FILE_BYTES = 1024 * 1024 * 1024;
  const MAX_SEND_BYTES = 1024 * 1024 * 1024;
  const CHUNK_ACK_TIMEOUT_MS = 15_000;
  const CHUNK_SEND_ATTEMPTS = 4;
  /** After this, a still-sending message gets its own Retry even if a newer one shows Seen. */
  const STUCK_SEND_MS = 8_000;
  /**
   * Chat text is held by the server until their tab confirms it, so a send only
   * waits for the server's receipt. Silence this long means the socket is dead.
   */
  const SERVER_ACK_TIMEOUT_MS = 6_000;
  const HELD_SEND_ATTEMPTS = 4;
  /** A confirmed message their tab has not read is sent again after this long. */
  const RESEND_AFTER_MS = 20_000;
  /** File parts, file-resume requests and call setup are live only, never held. */
  const LIVE_OPS = new Set(['chunk', 'need', 'ask-need', 'rtc']);
  let stuckPaintTimer = null;

  function formatMsgTime(at) {
    const d = new Date(Number(at));
    if (!at || Number.isNaN(d.getTime())) return '';
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === new Date().toDateString()) return time;
    return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${time}`;
  }

  function plainChat(value) {
    return String(value || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(div|p)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .trim();
  }

  function richChat(value) {
    const raw = String(value || '');
    if (!/<(strong|em|b|i|a|code|br|p)\b/i.test(raw)) return esc(raw);
    return global.AirdChatE2E?.sanitizeHtml?.(raw) || esc(plainChat(raw));
  }

  function markSig(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html || '');
    return [...tpl.content.querySelectorAll('strong, b, em, i, a, code')]
      .map((node) => `${node.tagName}:${(node.textContent || '').trim()}`)
      .join('|');
  }
  /** Stay under common SCTP/data-channel frame limits; large msgs are fragmented. */
  const DC_FRAME_CHARS = 12 * 1024;
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  const RECEIPT_RANK = { delivered: 1, decrypted: 2, seen: 3 };

  const rooms = new Map();
  /** Inbound ciphertext held until the room AES key is derived (rejoin race). */
  const pendingInbound = new Map();
  /** messageId → { settle(ok, err), minRank } while waiting for peer/server confirm. */
  const pendingDeliveries = new Map();
  /** `${bid}:${part}` → { settle(ok, err) } while waiting for peer part ack. */
  const pendingPartAcks = new Map();
  /** File part message id → its part-ack key, so a server refusal stops the wait. */
  const chunkByMessage = new Map();
  /** Message ids being sent right now; a rejoin must not send them twice. */
  const inFlight = new Set();
  let viewing = null;
  let draftPeer = null;
  /** Serialize decrypt work so chunk order matches arrival under load. */
  const inboundChain = new Map();

  function newEndpointId() {
    return b64(crypto.getRandomValues(new Uint8Array(12)))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  }

  /** Stable per browser profile; survives reloads. */
  const DEVICE_ID = (() => {
    const key = 'aird-enhanced-device-id';
    try {
      const existing = global.localStorage?.getItem(key);
      if (existing) return existing;
      const id = `d_${newEndpointId()}`;
      global.localStorage?.setItem(key, id);
      return id;
    } catch (_) {
      return `d_${newEndpointId()}`;
    }
  })();
  /**
   * Same tab across mobile-data drops and reloads. Tab close clears sessionStorage,
   * so another device still cannot join this secure chat.
   */
  const SESSION_ID = (() => {
    const key = 'aird-enhanced-session-id';
    try {
      const existing = global.sessionStorage?.getItem(key);
      if (existing) return existing;
      const id = `s_${newEndpointId()}`;
      global.sessionStorage?.setItem(key, id);
      return id;
    } catch (_) {
      return `s_${newEndpointId()}`;
    }
  })();

  const mediaWrites = new Set();
  let mediaDbPromise = null;

  function isKeptImage(mime, name, size) {
    const kind = String(mime || '');
    const label = String(name || '').toLowerCase();
    const image = kind.startsWith('image/') || /\.(jpe?g|png|gif|webp|avif|heic|bmp)$/.test(label);
    return image && size > 0 && size <= IMAGE_KEEP_MAX;
  }

  function mediaDb() {
    if (mediaDbPromise) return mediaDbPromise;
    mediaDbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error('no indexedDB'));
        return;
      }
      const req = global.indexedDB.open(MEDIA_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(MEDIA_STORE)) db.createObjectStore(MEDIA_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((err) => {
      mediaDbPromise = null;
      throw err;
    });
    return mediaDbPromise;
  }

  async function putMedia(key, blob) {
    const db = await mediaDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MEDIA_STORE, 'readwrite');
      tx.objectStore(MEDIA_STORE).put(blob, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getMedia(key) {
    const db = await mediaDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(MEDIA_STORE, 'readonly');
      const req = tx.objectStore(MEDIA_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function deleteMediaWhere(pred) {
    const db = await mediaDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MEDIA_STORE, 'readwrite');
      const req = tx.objectStore(MEDIA_STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (pred(String(cursor.key))) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function touchAlive() {
    try {
      const map = JSON.parse(global.localStorage.getItem(ALIVE_KEY) || '{}');
      map[SESSION_ID] = Date.now();
      global.localStorage.setItem(ALIVE_KEY, JSON.stringify(map));
    } catch (_) { /* private mode */ }
  }

  async function sweepDeadMedia() {
    touchAlive();
    let map = {};
    try { map = JSON.parse(global.localStorage.getItem(ALIVE_KEY) || '{}'); } catch (_) { map = {}; }
    const now = Date.now();
    const live = new Set([SESSION_ID]);
    for (const [id, ts] of Object.entries(map)) {
      if (now - Number(ts || 0) <= ALIVE_MS) live.add(id);
      else delete map[id];
    }
    try { global.localStorage.setItem(ALIVE_KEY, JSON.stringify(map)); } catch (_) { /* */ }
    try {
      await deleteMediaWhere((key) => !live.has(key.split(':')[0]));
    } catch (_) { /* */ }
  }

  function keepImage(room, message, att, index, blob) {
    if (!room || !message || !att || !blob) return;
    if (!isKeptImage(att.m || blob.type, att.n, blob.size)) return;
    att.k = `${SESSION_ID}:${room.roomId}:${message.id}:${index}`;
    let job;
    job = putMedia(att.k, blob).catch(() => {}).finally(() => mediaWrites.delete(job));
    mediaWrites.add(job);
  }

  async function flushMedia() {
    while (mediaWrites.size) await Promise.all([...mediaWrites]);
  }

  function forgetMessageMedia(roomId, messageId) {
    const prefix = `${SESSION_ID}:${roomId}:${messageId}:`;
    deleteMediaWhere((key) => key.startsWith(prefix)).catch(() => {});
  }

  function forgetRoomMedia(roomId) {
    const prefix = `${SESSION_ID}:${roomId}:`;
    deleteMediaWhere((key) => key.startsWith(prefix)).catch(() => {});
  }

  async function hydrateKeptImages() {
    let changed = false;
    for (const room of rooms.values()) {
      for (const message of room.messages || []) {
        for (const att of message.attachments || []) {
          if (!att?.k || att.url) continue;
          try {
            const blob = await getMedia(att.k);
            if (!blob) continue;
            att.url = URL.createObjectURL(blob);
            if (!att.m && blob.type) att.m = blob.type;
            changed = true;
          } catch (_) { /* missing store */ }
        }
      }
    }
    return changed;
  }

  function formatBytes(n) {
    const v = Number(n) || 0;
    if (v >= 1024 * 1024 * 1024) return `${Math.round((v / (1024 * 1024 * 1024)) * 10) / 10} GB`;
    if (v >= 1024 * 1024) return `${Math.round(v / (1024 * 1024))} MB`;
    if (v >= 1024) return `${Math.round(v / 1024)} KB`;
    return `${v} B`;
  }

  /** Fail the waits of one room only. Other chats keep sending. */
  function rejectRoomPending(roomId, reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || 'Transfer failed'));
    for (const map of [pendingDeliveries, pendingPartAcks]) {
      for (const pending of [...map.values()]) {
        if (roomId && pending.roomId && pending.roomId !== roomId) continue;
        try { pending.settle(false, err); } catch (_) { /* */ }
      }
    }
  }

  function rejectPartAcks(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || 'Transfer failed'));
    for (const pending of [...pendingPartAcks.values()]) {
      try { pending.settle(false, err); } catch (_) { /* */ }
    }
  }

  function waitMapEntry(map, key, timeoutMs, label, extra = {}) {
    return new Promise((resolve, reject) => {
      const prev = map.get(key);
      if (prev) {
        try { prev.settle(false, new Error('Superseded')); } catch (_) { /* */ }
      }
      const timer = global.setTimeout(() => {
        if (map.get(key) !== entry) return;
        map.delete(key);
        reject(new Error(`${label} timed out`));
      }, timeoutMs);
      const entry = {
        ...extra,
        settle(ok, err) {
          global.clearTimeout(timer);
          if (map.get(key) !== entry) return;
          map.delete(key);
          if (ok) resolve();
          else reject(err || new Error(`${label} failed`));
        },
      };
      map.set(key, entry);
    });
  }

  function waitConfirm(messageId, confirm = 'delivered', roomId = '', timeoutMs = CHUNK_ACK_TIMEOUT_MS) {
    const minRank = RECEIPT_RANK[confirm] || RECEIPT_RANK.delivered;
    const label = confirm === 'decrypted' ? 'Peer confirm' : 'Delivery';
    return waitMapEntry(pendingDeliveries, messageId, timeoutMs, label, { minRank, roomId });
  }

  function waitPartAck(bid, part, roomId = '') {
    return waitMapEntry(pendingPartAcks, `${bid}:${part}`, CHUNK_ACK_TIMEOUT_MS, 'Part ack', { roomId });
  }

  function endpointMeta() {
    return { device_id: DEVICE_ID, session_id: SESSION_ID };
  }

  function sendReceipt(room, messageId, status) {
    if (!room?.roomId || !messageId || !status) return;
    global.AirdChatWS?.send({
      type: 'enhanced_receipt',
      room_id: room.roomId,
      message_id: messageId,
      status,
      ...endpointMeta(),
    });
  }

  function ensureSources(room) {
    if (!room._sources) room._sources = new Map();
    return room._sources;
  }

  function missingPartsFor(room, bid) {
    const bundle = room._bundles?.[bid];
    let parts = Number(bundle?.parts) || 0;
    if (!parts) {
      for (const msg of room.messages || []) {
        const att = (msg.attachments || []).find((row) => row.bid === bid);
        if (att?.parts) parts = Number(att.parts) || parts;
      }
    }
    if (!parts) return [];
    const miss = [];
    for (let i = 0; i < parts; i += 1) {
      if (!chunkBlob(bundle || { chunks: {} }, i)) miss.push(i);
    }
    return miss;
  }

  function closeRtc(room) {
    if (!room) return;
    if (room._rtcDiscTimer) {
      global.clearTimeout(room._rtcDiscTimer);
      room._rtcDiscTimer = null;
    }
    try { room._dc?.close(); } catch (_) { /* */ }
    try { room._pc?.close(); } catch (_) { /* */ }
    room._dc = null;
    room._pc = null;
    room._dcFrags = null;
    room._rtcStarting = false;
    room._rtcLink = false;
  }

  function isRtcInitiator(room) {
    return String(me() || '') < String(room?.peer || '');
  }

  function wireDataChannel(room, channel) {
    room._dc = channel;
    channel.binaryType = 'arraybuffer';
    channel.addEventListener('open', () => {
      room._rtcLink = true;
      if (viewing === room.roomId) paint(room);
    });
    channel.addEventListener('close', () => {
      room._rtcLink = false;
      if (room._dc === channel) room._dc = null;
    });
    channel.addEventListener('error', () => {
      room._rtcLink = false;
    });
    channel.addEventListener('message', (ev) => {
      handleDcMessage(room, ev.data);
    });
  }

  function handleDcMessage(room, raw) {
    let data;
    try {
      data = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(new TextDecoder().decode(raw));
    } catch (_) {
      return;
    }
    if (data?.type === 'dc_frag') {
      if (!room._dcFrags) room._dcFrags = new Map();
      const id = String(data.id || '');
      if (!id) return;
      let bag = room._dcFrags.get(id);
      if (!bag) {
        bag = { n: Number(data.n) || 0, parts: {} };
        room._dcFrags.set(id, bag);
      }
      bag.parts[Number(data.i) || 0] = String(data.b || '');
      if (Object.keys(bag.parts).length < bag.n) return;
      let full = '';
      for (let i = 0; i < bag.n; i += 1) {
        if (bag.parts[i] == null) return;
        full += bag.parts[i];
      }
      room._dcFrags.delete(id);
      handleDcMessage(room, full);
      return;
    }
    if (data?.type === 'enhanced_receipt') {
      onReceipt(data);
      return;
    }
    if (data?.type === 'enhanced_part_ack') {
      onPartAck(data);
      return;
    }
    if (data?.type !== 'enhanced_msg' || !data.message_id) return;
    chainInbound(room.roomId, () => decryptInbound(room, {
      room_id: room.roomId,
      message_id: data.message_id,
      iv: data.iv,
      ct: data.ct,
      from: data.from || room.peer,
    }));
  }

  function sendReceiptFast(room, messageId, status) {
    sendReceipt(room, messageId, status);
    if (!room?._dc || room._dc.readyState !== 'open') return;
    try {
      room._dc.send(JSON.stringify({
        type: 'enhanced_receipt',
        room_id: room.roomId,
        message_id: messageId,
        status,
        ...endpointMeta(),
      }));
    } catch (_) { /* WS receipt already sent */ }
  }

  function directLinkReady(room) {
    const channel = room?._dc;
    if (!channel || channel.readyState !== 'open' || !room._rtcLink) return false;
    if (room._pc?.connectionState !== 'connected') return false;
    if (channel.bufferedAmount > 256 * 1024) return false;
    return true;
  }

  function dcSendRaw(room, text) {
    const channel = room._dc;
    if (!directLinkReady(room)) throw new Error('Direct link closed');
    if (text.length <= DC_FRAME_CHARS) {
      channel.send(text);
      return;
    }
    const id = newMessageId();
    const n = Math.ceil(text.length / DC_FRAME_CHARS);
    for (let i = 0; i < n; i += 1) {
      channel.send(JSON.stringify({
        type: 'dc_frag',
        id,
        i,
        n,
        b: text.slice(i * DC_FRAME_CHARS, (i + 1) * DC_FRAME_CHARS),
      }));
    }
  }

  function scheduleRtcRestart(room) {
    if (!room?.open || room._rtcRestartTimer) return;
    room._rtcRestartTimer = global.setTimeout(() => {
      room._rtcRestartTimer = null;
      if (!room.open) return;
      closeRtc(room);
      if (isRtcInitiator(room)) {
        kickRtc(room).catch(() => {});
        return;
      }
      sendRtcSignal(room, { k: 'restart' }).catch(() => {});
    }, 1000);
  }

  async function ensurePc(room) {
    const state = room._pc?.connectionState;
    if (room._pc && state !== 'closed' && state !== 'failed' && state !== 'disconnected') {
      return room._pc;
    }
    closeRtc(room);
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    room._pc = pc;
    pc.addEventListener('icecandidate', (ev) => {
      if (!ev.candidate) return;
      sendRtcSignal(room, { k: 'ice', candidate: ev.candidate.toJSON?.() || ev.candidate }).catch(() => {});
    });
    pc.addEventListener('connectionstatechange', () => {
      const next = pc.connectionState;
      if (next === 'connected') {
        if (room._rtcDiscTimer) {
          global.clearTimeout(room._rtcDiscTimer);
          room._rtcDiscTimer = null;
        }
        return;
      }
      if (next === 'failed' || next === 'closed') {
        room._rtcLink = false;
        if (room._pc === pc) scheduleRtcRestart(room);
        return;
      }
      if (next === 'disconnected') {
        room._rtcLink = false;
        if (room._rtcDiscTimer) global.clearTimeout(room._rtcDiscTimer);
        room._rtcDiscTimer = global.setTimeout(() => {
          room._rtcDiscTimer = null;
          if (room._pc === pc && pc.connectionState === 'disconnected') scheduleRtcRestart(room);
        }, 3000);
      }
    });
    pc.addEventListener('datachannel', (ev) => {
      if (ev.channel) wireDataChannel(room, ev.channel);
    });
    return pc;
  }

  async function sendRtcSignal(room, payload) {
    if (!room?.aes) return;
    await encryptAndSendReliable(
      room,
      JSON.stringify({ op: 'rtc', ...payload }),
      newMessageId(),
      { waitAck: false, forceWs: true },
    );
  }

  async function kickRtc(room) {
    if (!room?.open || !room.aes || !global.RTCPeerConnection) return;
    if (room._dc?.readyState === 'open') return;
    if (room._rtcStarting) return;
    room._rtcStarting = true;
    try {
      const pc = await ensurePc(room);
      if (!isRtcInitiator(room)) return;
      if (room._dc) return;
      wireDataChannel(room, pc.createDataChannel('aird-esc', { ordered: true }));
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await sendRtcSignal(room, { k: 'offer', sdp: { type: offer.type, sdp: offer.sdp } });
    } catch (_) {
      /* relay fallback stays available */
    } finally {
      room._rtcStarting = false;
    }
  }

  async function handleRtcSignal(room, parsed) {
    if (!room?.aes || !global.RTCPeerConnection) return;
    const kind = String(parsed.kind || '');
    try {
      const pc = await ensurePc(room);
      if (kind === 'restart') {
        if (!isRtcInitiator(room)) return;
        closeRtc(room);
        await kickRtc(room);
        return;
      }
      if (kind === 'offer' && parsed.sdp) {
        if (isRtcInitiator(room) && pc.signalingState !== 'stable') return;
        await pc.setRemoteDescription(parsed.sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await sendRtcSignal(room, { k: 'answer', sdp: { type: answer.type, sdp: answer.sdp } });
      } else if (kind === 'answer' && parsed.sdp) {
        if (pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription(parsed.sdp);
        }
      } else if (kind === 'ice' && parsed.candidate) {
        try {
          await pc.addIceCandidate(parsed.candidate);
        } catch (_) { /* out-of-order ice */ }
      }
    } catch (_) {
      /* keep using WS relay */
    }
  }

  async function fulfillNeed(room, bid, miss) {
    const src = ensureSources(room).get(bid);
    if (!src?.file) {
      status('Cannot resume — the file is no longer available on this device');
      return;
    }
    const list = Array.isArray(miss) && miss.length
      ? miss.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0 && n < src.parts)
      : [...Array(src.parts).keys()];
    if (!list.length) {
      status('Nothing missing to resend');
      return;
    }
    status(`Resending ${list.length} part${list.length === 1 ? '' : 's'}…`);
    for (const p of list) {
      const start = p * CHUNK_RAW_BYTES;
      const end = Math.min(src.size, start + CHUNK_RAW_BYTES);
      const slice = new Uint8Array(await src.file.slice(start, end).arrayBuffer());
      await sendChunkReliable(room, src, p, slice);
      for (const msg of room.messages || []) {
        for (const att of msg.attachments || []) {
          if (att.bid !== bid) continue;
          att.got = Math.max(Number(att.got) || 0, p + 1);
          att.parts = src.parts;
          att.pending = true;
        }
      }
      if (viewing === room.roomId) paint(room);
    }
    status('');
  }

  async function handleNeed(room, parsed) {
    await fulfillNeed(room, parsed.bid, parsed.miss);
  }

  async function handleAskNeed(room, parsed) {
    const bid = parsed.bid;
    if (!bid) return;
    const miss = missingPartsFor(room, bid);
    let parts = 0;
    for (const msg of room.messages || []) {
      const att = (msg.attachments || []).find((row) => row.bid === bid);
      if (att?.parts) parts = Number(att.parts) || parts;
    }
    await encryptAndSendReliable(
      room,
      JSON.stringify({ op: 'need', bid, miss, n: parts }),
      newMessageId(),
      { waitAck: true },
    );
  }

  async function resumeBundle(room, bid) {
    if (!room?.open || !room.aes || !bid) return;
    kickRtc(room).catch(() => {});
    const minePending = (room.messages || []).some((msg) => (
      msg.mine && (msg.attachments || []).some((att) => att.bid === bid && att.pending)
    ));
    if (minePending && ensureSources(room).has(bid)) {
      status('Asking them which parts are missing…');
      await encryptAndSendReliable(
        room,
        JSON.stringify({ op: 'ask-need', bid }),
        newMessageId(),
        { waitAck: true },
      );
      return;
    }
    const miss = missingPartsFor(room, bid);
    let parts = 0;
    for (const msg of room.messages || []) {
      const att = (msg.attachments || []).find((row) => row.bid === bid);
      if (att?.parts) parts = Number(att.parts) || parts;
    }
    const list = miss.length ? miss : [...Array(parts).keys()];
    if (!list.length) {
      tryCompleteBundle(room, bid);
      if (viewing === room.roomId) paint(room);
      return;
    }
    status(`Requesting ${list.length} missing part${list.length === 1 ? '' : 's'}…`);
    await encryptAndSendReliable(
      room,
      JSON.stringify({ op: 'need', bid, miss: list, n: parts }),
      newMessageId(),
      { waitAck: true },
    );
  }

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
        attachments: (message.attachments || []).map((file) => {
          const row = { n: file.n, m: file.m };
          if (file.k) row.k = file.k;
          if (file.b && String(file.b).length <= STORE_ATTACH_MAX_B) row.b = file.b;
          if (file.bid && file.pending) {
            row.bid = file.bid;
            row.parts = Number(file.parts) || 0;
            row.got = Number(file.got) || 0;
            row.pending = true;
          }
          return row;
        }),
        at: message.at,
        status: message.status || '',
        replyId: message.replyId || '',
        quote: message.quote || '',
        reactions: (message.reactions || []).map((row) => ({ emoji: row.emoji, user: row.user })),
        edited: !!message.edited,
        ...(packGif(message.gif) ? { gif: packGif(message.gif) } : {}),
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

  function attachmentsFromPersisted(stored) {
    if (!Array.isArray(stored)) return [];
    return stored.map((row) => {
      if (row?.b) return attachmentsFromStored([row])[0];
      if (row?.k) return { n: row.n || 'Photo', m: row.m || 'image/*', k: row.k, url: '' };
      if (row?.bid && row?.pending) {
        const stub = {
          n: row.n || 'file',
          m: row.m || 'application/octet-stream',
          bid: row.bid,
          parts: Number(row.parts) || 0,
        };
        const att = attachmentsFromStubs([stub])[0];
        if (att && row.got) att.got = Number(row.got) || 0;
        return att;
      }
      return { n: row?.n, m: row?.m, url: '' };
    }).filter(Boolean);
  }

  function resumeIncompleteBundles(room) {
    if (!room?.messages) return;
    let touched = false;
    for (const msg of room.messages) {
      for (const att of msg.attachments || []) {
        if (!att?.bid || !att.pending) continue;
        registerBundleStub(room, { bid: att.bid, parts: att.parts, n: att.n, m: att.m });
        if (tryCompleteBundle(room, att.bid)) touched = true;
      }
    }
    if (touched) saveStore();
  }

  function me() {
    return global.__AIRD_CHAT_USER__ || '';
  }

  function parsePayload(text) {
    const raw = String(text || '');
    try {
      const data = JSON.parse(raw);
      if (data && typeof data === 'object' && data.op) {
        if (data.op === 'chunk' || data.op === 'c') {
          return {
            op: 'chunk',
            bid: String(data.bid || ''),
            p: Number(data.p) || 0,
            n: Number(data.n) || 0,
            b: String(data.b || ''),
            name: String(data.fn || ''),
            mime: String(data.fm || ''),
          };
        }
        if (data.op === 'need') {
          return {
            op: 'need',
            bid: String(data.bid || ''),
            miss: Array.isArray(data.miss) ? data.miss.map((n) => Number(n)).filter((n) => Number.isFinite(n)) : [],
            n: Number(data.n) || 0,
          };
        }
        if (data.op === 'ask-need') {
          return { op: 'ask-need', bid: String(data.bid || '') };
        }
        if (data.op === 'rtc') {
          return {
            op: 'rtc',
            kind: String(data.k || ''),
            sdp: data.sdp || null,
            candidate: data.candidate || null,
          };
        }
        let state = null;
        if (data.s === 1 || data.s === true) state = true;
        else if (data.s === 0 || data.s === false) state = false;
        return {
          op: String(data.op),
          target: String(data.i || ''),
          emoji: String(data.e || ''),
          user: String(data.u || ''),
          text: String(data.t || ''),
          // Reactions say on or off, so a message delivered twice cannot flip it back.
          state,
          stored: [],
        };
      }
      if (data && typeof data === 'object' && (data.t != null || data.a || data.r || data.g)) {
        return {
          text: String(data.t || ''),
          stored: Array.isArray(data.a) ? data.a : [],
          replyId: String(data.r || ''),
          quote: String(data.q || ''),
          gif: packGif(data.g),
        };
      }
    } catch (_) { /* plain text */ }
    return { text: raw, stored: [] };
  }

  function packGif(gif) {
    if (!gif || typeof gif !== 'object') return null;
    const url = klipyMediaUrl(gif.url || gif.u);
    if (!url) return null;
    const id = String(gif.id || gif.i || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 80);
    const w = Math.min(4096, Math.max(0, Number(gif.width || gif.w) || 0));
    const h = Math.min(4096, Math.max(0, Number(gif.height || gif.h) || 0));
    return {
      i: id,
      u: url,
      w,
      h,
      p: klipyPage(gif.page || gif.p, id),
      n: String(gif.title || gif.n || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    };
  }

  function gifHtml(gif) {
    if (!gif?.u) return '';
    const size = gif.w > 0 && gif.h > 0 ? ` width="${gif.w}" height="${gif.h}"` : '';
    return `<a class="chat-klipy" href="${esc(gif.p)}" target="_blank" rel="noopener noreferrer"><img class="chat-klipy-img" src="${esc(gif.u)}" alt="${esc(gif.n || 'GIF')}"${size} crossorigin="anonymous" decoding="async"></a>`;
  }

  function replyMeta(room, reply) {
    if (!reply?.id) return null;
    const quote = String(reply.quote || quoteOf(findMsg(room, reply.id))).replace(/\s+/g, ' ').trim().slice(0, 80);
    return { id: String(reply.id), quote: quote || 'Message' };
  }

  function packPayload(text, stored, reply, gif) {
    const body = String(text || '');
    const extra = {};
    const packed = packGif(gif);
    if (reply?.id) {
      extra.r = String(reply.id);
      extra.q = String(reply.quote || 'Message').slice(0, 80);
    }
    if (packed) extra.g = packed;
    if (!stored?.length && !extra.r && !packed) return body;
    return JSON.stringify({ t: body, a: stored || [], ...extra });
  }

  function newBundleId() {
    return b64(crypto.getRandomValues(new Uint8Array(16)))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  }

  async function fileToStoredInline(file) {
    if (!file || !file.size) throw new Error('No file to attach.');
    if (file.size > INLINE_MAX_BYTES) {
      throw new Error('Inline attach too large');
    }
    const buf = await file.arrayBuffer();
    return {
      n: file.name || 'file',
      m: file.type || 'application/octet-stream',
      b: b64(new Uint8Array(buf)),
    };
  }

  function ensureBundles(room) {
    if (!room._bundles) room._bundles = {};
    return room._bundles;
  }

  function isChunkedStub(row) {
    return !!(row?.bid && Number(row.parts) > 0 && !row.b);
  }

  function chunkBlob(bundle, index) {
    return bundle.chunks[index] ?? bundle.chunks[String(index)] ?? null;
  }

  function chunkBytes(bundle, index) {
    const raw = chunkBlob(bundle, index);
    if (!raw) return null;
    if (raw instanceof Uint8Array) return raw;
    return unb64(String(raw));
  }

  function attachmentsFromStubs(stored) {
    return (stored || []).map((row) => {
      if (isChunkedStub(row)) {
        return {
          n: row.n || 'file',
          m: row.m || 'application/octet-stream',
          bid: row.bid,
          parts: Number(row.parts) || 0,
          got: 0,
          pending: true,
          url: '',
        };
      }
      if (row?.b) return attachmentsFromStored([row])[0];
      return null;
    }).filter(Boolean);
  }

  function registerBundleStub(room, row) {
    if (!row?.bid) return;
    const bundles = ensureBundles(room);
    const bundle = bundles[row.bid] || { chunks: {}, parts: 0, n: '', m: '' };
    bundles[row.bid] = bundle;
    const parts = Number(row.parts) || 0;
    if (parts > bundle.parts) bundle.parts = parts;
    if (row.n) bundle.n = row.n;
    if (row.m) bundle.m = row.m;
  }

  function syncAttachProgress(room, bid, got, total) {
    for (const msg of room.messages || []) {
      for (const att of msg.attachments || []) {
        if (att.bid !== bid) continue;
        att.got = got;
        if (total > 0) att.parts = total;
      }
    }
  }

  function tryCompleteBundle(room, bid) {
    const bundle = room._bundles?.[bid];
    if (!bundle) return false;
    for (const msg of room.messages || []) {
      const att = (msg.attachments || []).find((row) => row.bid === bid);
      if (att?.parts && bundle.parts < att.parts) bundle.parts = att.parts;
      if (att?.n && !bundle.n) bundle.n = att.n;
      if (att?.m && !bundle.m) bundle.m = att.m;
    }
    if (!bundle.parts || bundle.parts < 1) return false;
    const parts = [];
    for (let i = 0; i < bundle.parts; i += 1) {
      const slice = chunkBytes(bundle, i);
      if (!slice) return false;
      parts.push(slice);
    }
    const mime = bundle.m || 'application/octet-stream';
    const blob = new Blob(parts, { type: mime });
    const url = URL.createObjectURL(blob);
    let attached = false;
    for (const msg of room.messages || []) {
      const list = msg.attachments || [];
      for (let i = 0; i < list.length; i += 1) {
        const att = list[i];
        if (att.bid !== bid) continue;
        if (att.url) URL.revokeObjectURL(att.url);
        att.n = bundle.n || att.n || 'file';
        att.m = mime;
        att.url = url;
        keepImage(room, msg, att, i, blob);
        delete att.b;
        delete att.pending;
        delete att.bid;
        delete att.parts;
        delete att.got;
        attached = true;
      }
    }
    bundle.chunks = {};
    delete room._bundles[bid];
    return attached;
  }

  async function applyChunk(room, parsed) {
    const bid = parsed.bid;
    if (!bid || !parsed.b) return;
    const bundles = ensureBundles(room);
    const bundle = bundles[bid] || {
      chunks: {},
      parts: parsed.n || 0,
      n: parsed.name || '',
      m: parsed.mime || '',
    };
    bundles[bid] = bundle;
    if (parsed.n > bundle.parts) bundle.parts = parsed.n;
    if (parsed.name) bundle.n = parsed.name;
    if (parsed.mime) bundle.m = parsed.mime;
    for (const msg of room.messages || []) {
      const att = (msg.attachments || []).find((row) => row.bid === bid);
      if (att) {
        bundle.n = bundle.n || att.n;
        bundle.m = bundle.m || att.m;
        if (!bundle.parts && att.parts) bundle.parts = att.parts;
      }
    }
    try {
      bundle.chunks[parsed.p] = unb64(parsed.b);
    } catch (_) {
      bundle.chunks[parsed.p] = parsed.b;
    }
    const got = Object.keys(bundle.chunks).length;
    syncAttachProgress(room, bid, got, bundle.parts);
    const done = tryCompleteBundle(room, bid);
    if (done) await flushMedia();
    const partAck = {
      type: 'enhanced_part_ack',
      room_id: room.roomId,
      bid,
      part: parsed.p,
      ...endpointMeta(),
    };
    global.AirdChatWS?.send(partAck);
    if (room._dc?.readyState === 'open') {
      try { room._dc.send(JSON.stringify(partAck)); } catch (_) { /* */ }
    }
    if (done || got === 1 || got % 4 === 0) {
      if (done) saveStore();
      if (viewing === room.roomId) paint(room);
    }
  }

  async function prepareAttachmentPlan(files) {
    const stubs = [];
    const chunks = [];
    const localByBid = new Map();
    let total = 0;
    for (const file of files) {
      if (!file?.size) throw new Error('No file to attach.');
      if (file.size > MAX_FILE_BYTES) {
        throw new Error(`Each file can be up to ${formatBytes(MAX_FILE_BYTES)} in Enhanced Secure Chat.`);
      }
      total += file.size;
      if (total > MAX_SEND_BYTES) {
        throw new Error(`Up to ${formatBytes(MAX_SEND_BYTES)} of attachments per message.`);
      }
      const name = file.name || 'file';
      const mime = file.type || 'application/octet-stream';
      if (file.size <= INLINE_MAX_BYTES) {
        stubs.push(await fileToStoredInline(file));
        continue;
      }
      const bid = newBundleId();
      const parts = Math.ceil(file.size / CHUNK_RAW_BYTES);
      stubs.push({ n: name, m: mime, bid, parts, pending: true });
      localByBid.set(bid, file);
      chunks.push({ bid, parts, name, mime, file, size: file.size });
    }
    return { stubs, chunks, localByBid };
  }

  /** Mark one of my messages as not sent. Other messages are left alone. */
  function failMessage(roomId, messageId, reason) {
    const room = rooms.get(roomId);
    const message = room?.messages?.find((item) => item.mine && item.id === messageId);
    if (!message || message.status !== 'sending') return;
    message.status = 'failed';
    delete message.sendingSince;
    saveStore();
    if (viewing === roomId) paint(room);
    status(reason || 'Message not sent');
  }

  function publishSession() {
    global.AirdChatWS?.send({
      type: 'session_hello',
      ...endpointMeta(),
    });
  }

  function forThisSession(msg) {
    const target = String(msg?.to_session || msg?.session_id_target || '');
    if (!target) return true;
    return target === SESSION_ID;
  }

  /** Only a message the server has not accepted yet is still sending. */
  function isPendingSend(status) {
    return status === 'sending';
  }

  function sendConfirmed(room, messageId) {
    const message = findMsg(room, messageId);
    return (RECEIPT_RANK[message?.status] || 0) >= RECEIPT_RANK.delivered;
  }

  function markSending(message) {
    if (!message) return;
    message.status = 'sending';
    message.sendingSince = Date.now();
  }

  function isStuckSending(message, now = Date.now()) {
    if (!message?.mine || !isPendingSend(message.status)) return false;
    const since = Number(message.sendingSince) || Number(message.at) || 0;
    return since > 0 && (now - since) >= STUCK_SEND_MS;
  }

  function scheduleStuckPaint(room) {
    if (stuckPaintTimer) {
      global.clearTimeout(stuckPaintTimer);
      stuckPaintTimer = null;
    }
    if (!room || viewing !== room.roomId) return;
    const now = Date.now();
    let soonest = 0;
    for (const message of room.messages || []) {
      if (!message?.mine || !isPendingSend(message.status)) continue;
      const since = Number(message.sendingSince) || Number(message.at) || now;
      const due = since + STUCK_SEND_MS - now;
      if (due <= 0) {
        soonest = 0;
        break;
      }
      if (!soonest || due < soonest) soonest = due;
    }
    if (!soonest && !(room.messages || []).some((m) => isStuckSending(m, now) || isPendingSend(m?.status))) {
      return;
    }
    stuckPaintTimer = global.setTimeout(() => {
      stuckPaintTimer = null;
      if (viewing !== room.roomId) return;
      paint(room);
      scheduleStuckPaint(room);
    }, Math.max(250, soonest || STUCK_SEND_MS));
  }

  /** Rebuild what a stored outbound message carried, for a resend under the same id. */
  function outboundPayload(room, message) {
    const stubs = [];
    for (const att of message.attachments || []) {
      if (att?.bid && att.pending) {
        stubs.push({
          n: att.n,
          m: att.m,
          bid: att.bid,
          parts: att.parts,
          pending: true,
        });
      } else if (att?.b) {
        stubs.push({ n: att.n, m: att.m, b: att.b });
      } else if (att?.url && att.bid) {
        stubs.push({
          n: att.n,
          m: att.m,
          bid: att.bid,
          parts: att.parts || 0,
          pending: true,
        });
      }
    }
    const reply = replyMeta(room, message.replyId
      ? { id: message.replyId, quote: message.quote || '' }
      : null);
    return { plain: packPayload(message.text || '', stubs, reply, message.gif), stubs };
  }

  async function resendFailed(id) {
    const room = viewing ? rooms.get(viewing) : null;
    const message = findMsg(room, id);
    if (!room?.open || !room.aes || !message?.mine) return;
    if (message.status !== 'failed' && message.status !== 'sending') return;
    const { plain, stubs } = outboundPayload(room, message);
    markSending(message);
    saveStore();
    paint(room);
    scheduleStuckPaint(room);
    try {
      kickRtc(room).catch(() => {});
      await sendHeld(room, plain, message.id);
    } catch (err) {
      if (isPendingSend(message.status)) {
        message.status = 'failed';
        delete message.sendingSince;
        saveStore();
        paint(room);
      }
      status(err.message || 'Message not sent');
      return;
    }
    try {
      for (const stub of stubs) {
        if (!stub.pending || !stub.bid) continue;
        const src = ensureSources(room).get(stub.bid);
        if (!src) continue;
        const miss = [...Array(src.parts).keys()];
        await fulfillNeed(room, stub.bid, miss);
      }
    } catch (err) {
      // The text went through. A file part needs them online; Continue resumes it.
      status(`${err.message || 'A file did not finish sending'}. Tap Continue when ${room.peer} is back.`);
    }
    saveStore();
    paint(room);
    scheduleStuckPaint(room);
  }

  /**
   * Our tab or theirs just (re)joined. Send again what the server never
   * accepted, and what it accepted but their tab has not confirmed, in case a
   * server restart lost it. Their tab drops duplicates by message id.
   */
  function resendUnconfirmed(room) {
    if (!room?.open || !room.aes || room._resending) return;
    const now = Date.now();
    const due = (room.messages || []).filter((m) => m?.mine && !inFlight.has(m.id) && (
      m.status === 'sending'
      || (m.status === 'delivered'
        && now - (Number(m.lastSentAt) || Number(m.at) || 0) >= RESEND_AFTER_MS)
    ));
    if (!due.length) return;
    room._resending = true;
    (async () => {
      for (const message of due) {
        if (rooms.get(room.roomId) !== room || !room.open) break;
        if (message.status !== 'sending' && message.status !== 'delivered') continue;
        try {
          await sendHeld(room, outboundPayload(room, message).plain, message.id);
        } catch (_) {
          /* Left as it is; the next rejoin tries again. */
        }
      }
    })().finally(() => {
      room._resending = false;
      if (viewing === room.roomId) paint(room);
    });
  }

  /**
   * Drop a room from this tab. *why* says who ended it and why
   * ({ reason, by, minutes }); the page shows that instead of a bare "ended".
   */
  function wipe(roomId, why) {
    const room = rooms.get(roomId);
    if (room) {
      closeRtc(room);
      revokeRoomMedia(room);
      forgetRoomMedia(roomId);
    }
    rooms.delete(roomId);
    pendingInbound.delete(roomId);
    rejectRoomPending(roomId, 'Secure chat ended');
    saveStore();
    const wasViewing = viewing === roomId;
    if (wasViewing) {
      viewing = null;
      paintEnded();
    }
    if (room || wasViewing) {
      emitView({
        kind: 'ended',
        roomId: String(roomId || ''),
        peer: String(room?.peer || ''),
        reason: String(why?.reason || 'gone'),
        by: String(why?.by || ''),
        minutes: Number(why?.minutes) || 0,
        viewing: wasViewing,
      });
    }
    global.AirdChatPage?.refreshList?.();
  }

  function epkText(roomId, epk) {
    return `${roomId}\n${epk?.x || ''}\n${epk?.y || ''}`;
  }

  async function signEpk(roomId, epk, peer) {
    // Both of us have end-to-end encryption on: this device's Ed25519 key signs (apps/chat/e2ee/secure.ts).
    const deviceSign = global.__AIRD_SECURE_SIGN__;
    if (typeof deviceSign === 'function') {
      const signed = await deviceSign(roomId, epk, peer).catch(() => null);
      if (signed) return signed;
    }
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
    // A device signature, or a peer with end-to-end encryption on: checked
    // against their verified key log, never the server-served identity.
    const deviceVerify = global.__AIRD_SECURE_VERIFY__;
    if (typeof deviceVerify === 'function') {
      const verdict = await deviceVerify(peer, roomId, epk, sig).catch(() => false);
      if (verdict === true || verdict === false) return verdict;
    }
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
    // New UI hook: it shows the failure itself instead of alert().
    if (typeof global.__AIRD_ENHANCED_FAIL__ === 'function' && global.__AIRD_ENHANCED_FAIL__(text)) return;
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

  /** New UI hook: say a room, the status line or typing changed. Needs no DOM. */
  function emitView(detail) {
    try { global.dispatchEvent(new CustomEvent('aird:enhanced', { detail })); } catch (_) { /* */ }
  }

  function status(text) {
    emitView({ kind: 'status', text: String(text || '') });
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
    emitView({ kind: 'room', roomId: String(room?.roomId || '') });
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
    const link = room._rtcLink ? 'Direct peer link active.' : 'Using encrypted relay (direct link when available).';
    const banner = `<div class="chat-enhanced-banner">One tab ↔ one tab only. Closing this tab ends the chat and drops its messages — other devices never see it. If they step away, messages wait on the server, still encrypted, and arrive when they are back; after 10 minutes away the chat ends. ${esc(link)} If a file transfer stalls, tap Continue.</div>`;

    const lastMineId = [...(room.messages || [])].reverse().find((m) => m.mine)?.id || '';
    const now = Date.now();

    function shouldShowStatus(m) {
      if (!m?.mine) return false;
      if (m.status === 'failed' || isStuckSending(m, now)) return true;
      // Normal chat UX: only the latest outbound shows Delivered/Seen.
      return String(m.id) === String(lastMineId);
    }

    function msgHtml(m) {
      const id = esc(m.id);
      const text = m.text
        ? `<div class="chat-msg-text">${richChat(m.text)}</div>`
        : '';
      const gif = gifHtml(m.gif);
      const quoted = m.replyId ? (m.quote || quoteOf(findMsg(room, m.replyId)) || 'Message') : '';
      const quote = m.replyId
        ? `<button type="button" class="chat-quote" data-jump="${esc(m.replyId)}">${esc(quoted)}</button>`
        : '';
      const files = (m.attachments || []).map((file) => {
        if (file.pending && !file.url) {
          const total = Number(file.parts) || 0;
          const got = Number(file.got) || 0;
          const pct = total > 0 ? Math.min(100, Math.round((got / total) * 100)) : 0;
          const hint = total > 0
            ? `${got}/${total} parts · ${pct}%`
            : 'Starting…';
          const bid = esc(file.bid || '');
          return `<span class="chat-enhanced-file chat-enhanced-file--pending">${esc(file.n || 'file')}<span class="chat-enhanced-progress"><span style="width:${pct}%"></span></span><small>${esc(hint)} — stay in Chat until complete</small><button type="button" class="chat-enhanced-continue" data-resume-bid="${bid}">Continue</button></span>`;
        }
        if (String(file.m || '').startsWith('image/') && file.url) {
          const gif = String(file.m || '').startsWith('image/gif') ? ' data-gif="1"' : '';
          return `<img class="chat-enhanced-img" src="${esc(file.url)}" data-full="${esc(file.url)}" alt="${esc(file.n || 'Photo')}" draggable="false" decoding="async" tabindex="0" role="button"${gif}>`;
        }
        if (file.n) {
          return `<span class="chat-enhanced-file">${esc(file.n)}</span>`;
        }
        return '';
      }).join('');
      const edited = m.edited ? '<span class="chat-edited">edited</span>' : '';
      const counts = new Map();
      for (const row of m.reactions || []) {
        const bucket = counts.get(row.emoji) || { n: 0, mine: false };
        bucket.n += 1;
        if (row.user === me()) bucket.mine = true;
        counts.set(row.emoji, bucket);
      }
      const chips = [...counts.entries()].map(([emoji, bucket]) =>
        `<button type="button" class="chat-react-chip${bucket.mine ? ' is-mine' : ''}" data-emoji="${esc(emoji)}" data-id="${id}">${emoji} ${bucket.n}</button>`
      ).join('');
      const emojis = ['👍', '❤️', '😂', '🎉'].map((emoji) =>
        `<button type="button" class="chat-react-emoji" data-emoji="${emoji}" data-id="${id}">${emoji}</button>`
      ).join('') + `<button type="button" class="chat-react-emoji" data-react-more="${id}" aria-label="All emoji">＋</button>`;
      const editAct = m.mine && m.text
        ? `<button type="button" data-act="edit" data-id="${id}">Edit</button>`
        : '';
      const deleteAct = `<button type="button" data-act="delete" data-id="${id}">Delete</button>`;
      const copyAct = m.text ? `<button type="button" data-act="copy" data-id="${id}">Copy</button>` : '';
      const stuck = isStuckSending(m, now);
      const canRetry = m.mine && (m.status === 'failed' || stuck);
      const statusLabel = shouldShowStatus(m) ? receiptLabel(m.status) : '';
      const resendAct = canRetry
        ? `<button type="button" data-act="resend" data-id="${id}">Retry</button>`
        : '';
      const retryBtn = m.status === 'failed'
        ? `<button type="button" class="chat-enhanced-resend" data-act="resend" data-id="${id}">Message not sent · Retry</button>`
        : (stuck
          ? `<button type="button" class="chat-enhanced-resend chat-enhanced-resend--stuck" data-act="resend" data-id="${id}">Still sending · Retry</button>`
          : '');
      const statusHtml = retryBtn
        || (statusLabel
          ? `<div class="chat-seen${m.status === 'failed' ? ' chat-seen--failed' : isPendingSend(m.status) ? ' chat-seen--pending' : ''}" data-msg-status="${id}">${esc(statusLabel)}</div>`
          : '');
      const timeLabel = formatMsgTime(m.at);
      const timeHtml = timeLabel ? `<div class="chat-msg-time">${esc(timeLabel)}</div>` : '';
      return `<div class="chat-msg-row ${m.mine ? 'chat-msg-row--mine' : 'chat-msg-row--theirs'}${m.status === 'failed' ? ' chat-msg-row--failed' : ''}" data-enhanced="1" data-msg-id="${id}" data-mine="${m.mine ? '1' : '0'}"><div class="chat-msg-stack"><div class="chat-msg-main"><div class="chat-hover-bar" role="toolbar" aria-label="Message actions">${emojis}<details class="chat-msg-more"><summary aria-label="More">⋯</summary><div class="chat-msg-more-list"><button type="button" data-act="reply" data-id="${id}">Reply</button>${copyAct}${editAct}${resendAct}${deleteAct}</div></details></div><div class="aird-chat-bubble ${m.mine ? 'aird-chat-bubble--mine' : 'aird-chat-bubble--theirs'}"><div class="aird-chat-bubble-body">${quote}${text}${gif}${files}${edited}</div>${chips ? `<div class="chat-react-row">${chips}</div>` : ''}</div></div>${timeHtml}${statusHtml}</div></div>`;
    }
    const body = (room.messages || []).map(msgHtml).join('');
    const request = room.requested
      ? `<div class="chat-enhanced-request"><p>${esc(room.peer)} wants to start an Enhanced Secure Chat.</p><div><button type="button" id="chatEnhancedAccept" class="btn btn-primary btn-sm">Accept</button><button type="button" id="chatEnhancedDecline" class="btn btn-ghost btn-sm">Decline</button></div></div>`
      : '';
    messages.innerHTML = banner + request + (body || (room.requested ? '' : '<div class="chat-empty"><p>No messages yet</p></div>'));
    messages.querySelectorAll('.chat-klipy-img, .chat-enhanced-img[data-gif="1"]').forEach((img) => {
      armGif(img, { controls: true });
    });
    messages.querySelectorAll('.chat-enhanced-img').forEach((img) => {
      img.addEventListener('dragstart', (e) => e.preventDefault());
      img.addEventListener('click', () => {
        const url = img.dataset.full || img.src;
        if (url) global.open(url, '_blank', 'noopener,noreferrer');
      });
      img.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          img.click();
        }
      });
    });
    document.getElementById('chatEnhancedAccept')?.addEventListener('click', () => {
      accept(room.roomId).catch((err) => failUser(err?.message || 'Could not accept'));
    });
    document.getElementById('chatEnhancedDecline')?.addEventListener('click', () => decline(room.roomId));
    messages.querySelectorAll('[data-resume-bid]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const bid = btn.getAttribute('data-resume-bid');
        resumeBundle(room, bid).catch((err) => status(err.message || 'Could not continue transfer'));
      });
    });
    messages.scrollTop = messages.scrollHeight;
    scheduleStuckPaint(room);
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
      sendReceipt(room, message.id, 'seen');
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
    resumeIncompleteBundles(room);
    const waiting = (room.messages || []).some((m) => (m.attachments || []).some((a) => a.k && !a.url));
    if (room.open) kickRtc(room).catch(() => {});
    saveStore();
    global.AirdChatPage?.enterEnhancedSecure?.();
    paint(room);
    if (waiting) {
      hydrateKeptImages().then((changed) => {
        if (changed && viewing === roomId) paint(rooms.get(roomId));
      }).catch(() => {});
    }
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
    // wake() arms a 2s reconnect probe. Doing that on every send closed a live
    // socket and dropped the message that was just written.
    if (global.AirdChatWS?.isOpen()) return true;
    try { global.AirdChatWS?.wake?.('enhanced'); } catch (_) { /* */ }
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
    if (!global.AirdChatWS?.send({
      type: 'enhanced_invite',
      peer: name,
      ...endpointMeta(),
    })) {
      draftPeer = null;
      failUser('Chat connection is not open. Keep the app online and try again.');
    }
  }

  function end(roomId) {
    const id = roomId || viewing;
    const room = id ? rooms.get(id) : null;
    if (!room) return;
    global.AirdChatWS?.send({ type: 'enhanced_close', room_id: room.roomId, reason: 'closed' });
    wipe(room.roomId, { reason: 'closed', by: me() });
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
    global.AirdChatWS?.send({ type: 'enhanced_close', room_id: room.roomId, reason: 'declined' });
    wipe(room.roomId, { reason: 'declined', by: me() });
  }

  function newMessageId() {
    return b64(crypto.getRandomValues(new Uint8Array(18)))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  }

  async function encryptAndSend(room, plain, messageId = newMessageId(), { forceWs = false, hold = false } = {}) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      room.aes,
      new TextEncoder().encode(plain),
    );
    const packet = {
      type: 'enhanced_msg',
      room_id: room.roomId,
      message_id: messageId,
      v: 1,
      iv: b64(iv),
      ct: b64(ct),
      from: me(),
      ...endpointMeta(),
    };
    // Never mark delivered here — only the peer's decrypt/part-ack proves receipt.
    // Held messages always use the relay: the server keeps them for their tab.
    if (!hold && !forceWs && directLinkReady(room)) {
      try {
        dcSendRaw(room, JSON.stringify(packet));
        return messageId;
      } catch (_) {
        /* fall through to WS relay */
      }
    }
    if (!await ensureWs()) throw new Error('Chat connection is not open');
    if (!global.AirdChatWS?.send({
      type: 'enhanced_msg',
      room_id: room.roomId,
      message_id: messageId,
      v: 1,
      iv: packet.iv,
      ct: packet.ct,
      ...(hold ? { hold: 1 } : {}),
      ...endpointMeta(),
    })) {
      throw new Error('Chat connection is not open');
    }
    return messageId;
  }

  async function recoverLink(room) {
    status('Reconnecting…');
    global.AirdChatWS?.wake?.('enhanced-recover');
    await ensureWs();
    try { await sendJoin(room); } catch (_) { /* rejoin on the next wake */ }
    if (room._dc?.readyState !== 'open') scheduleRtcRestart(room);
  }

  /**
   * The server did not answer, so the socket is dead even if it still says
   * open. Open a new one; rejoin() runs on chat_ws_open and rebinds this tab.
   */
  async function freshSocket() {
    status('Reconnecting…');
    global.AirdChatWS?.reconnect?.();
    const ok = typeof global.AirdChatWS?.whenOpen === 'function'
      ? await global.AirdChatWS.whenOpen(15000)
      : !!global.AirdChatWS?.isOpen?.();
    status('');
    return ok;
  }

  /**
   * Chat text, edits, reactions and deletes. The server keeps the ciphertext
   * until their tab confirms it, so this only waits for the server's receipt.
   * Delivered and Seen arrive later through onReceipt.
   */
  async function sendHeld(room, plain, messageId) {
    let lastErr = null;
    inFlight.add(messageId);
    try {
      for (let attempt = 0; attempt < HELD_SEND_ATTEMPTS; attempt += 1) {
        try {
          if (sendConfirmed(room, messageId)) return messageId;
          const socketOpen = !!global.AirdChatWS?.isOpen?.();
          // One missed receipt is not a dead socket. Reconnecting here drops the
          // receipt that is about to arrive and the retry fails with it.
          if (attempt > 0 && (!socketOpen || attempt >= 2) && !await freshSocket()) {
            lastErr = new Error('Chat connection is not open');
            continue;
          }
          const message = findMsg(room, messageId);
          if (message) message.lastSentAt = Date.now();
          const accepted = waitConfirm(messageId, 'delivered', room.roomId, SERVER_ACK_TIMEOUT_MS);
          // Rejected by our own guard when the socket is closed; the wait below reports it.
          accepted.catch(() => {});
          await encryptAndSend(room, plain, messageId, { forceWs: true, hold: true });
          await accepted;
          return messageId;
        } catch (err) {
          lastErr = err;
          if (sendConfirmed(room, messageId)) return messageId;
          const pending = pendingDeliveries.get(messageId);
          if (pending) {
            try { pending.settle(false, err); } catch (_) { /* */ }
          }
          // The server refused it (room ended, too many waiting): retrying will not help.
          if (err?.final) break;
        }
      }
    } finally {
      inFlight.delete(messageId);
    }
    throw lastErr || new Error('Message not sent');
  }

  /** Live-only control frames (file resume requests, call setup). */
  async function encryptAndSendReliable(room, plain, messageId, {
    waitAck = true,
    forceWs = false,
    confirm = 'delivered',
  } = {}) {
    const mid = messageId || newMessageId();
    let lastErr = null;
    for (let attempt = 0; attempt < CHUNK_SEND_ATTEMPTS; attempt += 1) {
      try {
        if (attempt > 0) await recoverLink(room);
        // The ack comes from the server, so anything that waits for it uses the relay.
        const viaWs = forceWs || waitAck || attempt > 0 || !directLinkReady(room);
        const delivery = waitAck ? waitConfirm(mid, confirm, room.roomId) : null;
        delivery?.catch(() => {});
        await encryptAndSend(room, plain, mid, { forceWs: viaWs });
        if (delivery) await delivery;
        return mid;
      } catch (err) {
        lastErr = err;
        const pending = pendingDeliveries.get(mid);
        if (pending) {
          try { pending.settle(false, err); } catch (_) { /* */ }
        }
        if (err?.final) break;
      }
    }
    throw lastErr || new Error('They are not in this secure chat right now');
  }

  async function sendChunkReliable(room, file, partIndex, slice) {
    let lastErr = null;
    const ackKey = `${file.bid}:${partIndex}`;
    for (let attempt = 0; attempt < CHUNK_SEND_ATTEMPTS; attempt += 1) {
      const mid = newMessageId();
      try {
        if (attempt > 0) await recoverLink(room);
        // Part ack from the peer is the only real proof; ignore relay "delivered".
        const partAck = waitPartAck(file.bid, partIndex, room.roomId);
        partAck.catch(() => {});
        chunkByMessage.set(mid, ackKey);
        const viaWs = attempt > 0 || !directLinkReady(room);
        await encryptAndSend(room, JSON.stringify({
          op: 'chunk',
          bid: file.bid,
          p: partIndex,
          n: file.parts,
          b: b64(slice),
          fn: file.name,
          fm: file.mime,
        }), mid, { forceWs: viaWs });
        await partAck;
        return mid;
      } catch (err) {
        lastErr = err;
        const ack = pendingPartAcks.get(ackKey);
        if (ack) {
          try { ack.settle(false, err); } catch (_) { /* */ }
        }
        // They are not online: parts are live only, so stop and let Continue resume.
        if (err?.final) break;
      } finally {
        chunkByMessage.delete(mid);
      }
    }
    throw lastErr || new Error('Attachment chunk could not be delivered');
  }

  function findMsg(room, id) {
    return (room?.messages || []).find((item) => item.id === id) || null;
  }

  function toggleReaction(message, emoji, user) {
    message.reactions = message.reactions || [];
    const idx = message.reactions.findIndex((row) => row.emoji === emoji && row.user === user);
    if (idx >= 0) message.reactions.splice(idx, 1);
    else message.reactions.push({ emoji, user });
  }

  function hasReaction(message, emoji, user) {
    return (message?.reactions || []).some((row) => row.emoji === emoji && row.user === user);
  }

  function setReaction(message, emoji, user, on) {
    if (hasReaction(message, emoji, user) !== !!on) toggleReaction(message, emoji, user);
  }

  function applyOp(room, parsed) {
    const message = findMsg(room, parsed.target);
    if (parsed.op === 'delete') {
      if (!message) return;
      revokeMsgMedia(message);
      forgetMessageMedia(room.roomId, message.id);
      room.messages = room.messages.filter((item) => item.id !== message.id);
      return;
    }
    if (!message) return;
    if (parsed.op === 'edit') {
      message.text = parsed.text;
      message.edited = true;
    } else if (parsed.op === 'react' && parsed.emoji && parsed.user) {
      if (parsed.state === null || parsed.state === undefined) {
        toggleReaction(message, parsed.emoji, parsed.user);
      } else {
        setReaction(message, parsed.emoji, parsed.user, parsed.state);
      }
    }
  }

  /** Edits, reactions and deletes are held like chat text, so they arrive too. */
  async function sendControl(room, payload) {
    if (!room?.open || !room.aes) throw new Error(`Waiting for ${room.peer}`);
    await sendHeld(room, JSON.stringify(payload), newMessageId());
  }

  async function react(id, emoji) {
    const room = viewing ? rooms.get(viewing) : null;
    const message = findMsg(room, id);
    if (!room || !message || !emoji) return;
    const on = !hasReaction(message, emoji, me());
    await sendControl(room, { op: 'react', i: id, e: emoji, u: me(), s: on ? 1 : 0 });
    setReaction(message, emoji, me(), on);
    saveStore();
    paint(room);
  }

  function quoteOf(message) {
    const text = plainChat(message?.text).replace(/\s+/g, ' ');
    if (text) return text.slice(0, 80);
    if (message?.gif?.u) return 'GIF';
    if ((message?.attachments || []).some((file) => String(file.m || '').startsWith('image/'))) return 'Photo';
    if (message?.attachments?.length) return 'File';
    return 'Message';
  }

  function editMessage(id) {
    const room = viewing ? rooms.get(viewing) : null;
    const message = findMsg(room, id);
    const row = document.querySelector(`#chatMessages [data-msg-id="${CSS.escape(id)}"] .chat-msg-text`);
    if (!room || !message?.mine || !row || row.isContentEditable) return;
    const original = message.text || '';
    row.contentEditable = 'true';
    row.classList.add('chat-msg-text--editing');
    row.focus();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      row.removeEventListener('keydown', onKey);
      row.removeEventListener('blur', onBlur);
      const nextHtml = global.AirdChatE2E?.sanitizeHtml?.(row.innerHTML) || (row.innerText || '').trim();
      const next = /<(strong|em|b|i|a|code|br)\b/i.test(nextHtml) ? nextHtml : plainChat(nextHtml);
      if (!save || !plainChat(next) || (plainChat(next) === plainChat(original) && markSig(next) === markSig(original))) {
        paint(room);
        return;
      }
      try {
        await sendControl(room, { op: 'edit', i: id, t: next });
        message.text = next;
        message.edited = true;
        saveStore();
      } catch (err) {
        status(err.message || 'Could not edit');
      }
      paint(room);
    };
    const onKey = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    };
    const onBlur = () => { finish(true); };
    row.addEventListener('keydown', onKey);
    row.addEventListener('blur', onBlur);
  }

  async function onAction(act, id) {
    const room = viewing ? rooms.get(viewing) : null;
    const message = findMsg(room, id);
    if (!room || !message) return;
    if (act === 'reply') {
      global.AirdChatPage?.setReply?.(id, quoteOf(message));
      return;
    }
    if (act === 'copy') {
      if (!message.text) return;
      try { await navigator.clipboard.writeText(plainChat(message.text)); } catch (_) { /* ignore */ }
      return;
    }
    if (act === 'edit') {
      editMessage(id);
      return;
    }
    if (act === 'resend') {
      await resendFailed(id);
      return;
    }
    if (act === 'delete') {
      if (!global.confirm('Delete this message for everyone?')) return;
      await sendControl(room, { op: 'delete', i: id });
      revokeMsgMedia(message);
      forgetMessageMedia(room.roomId, message.id);
      room.messages = room.messages.filter((item) => item.id !== id);
      saveStore();
      paint(room);
    }
  }

  async function sendGif(item, reply = null) {
    const room = viewing ? rooms.get(viewing) : null;
    const gif = packGif(item);
    if (!room) throw new Error('Open Enhanced Secure Chat before sending a GIF');
    if (!gif) throw new Error('Could not send GIF');
    if (!room.open || !room.aes) throw new Error(`Waiting for ${room.peer}`);
    const linked = replyMeta(room, reply);
    const plain = packPayload('', [], linked, gif);
    const messageId = newMessageId();
    const outbound = {
      id: messageId,
      mine: true,
      text: '',
      gif,
      attachments: [],
      at: Date.now(),
      status: 'sending',
      sendingSince: Date.now(),
      replyId: linked?.id || '',
      quote: linked?.quote || '',
      reactions: [],
      edited: false,
    };
    room.messages.push(outbound);
    saveStore();
    paint(room);
    scheduleStuckPaint(room);
    try {
      await sendHeld(room, plain, messageId);
      saveStore();
      paint(room);
    } catch (err) {
      if (!isPendingSend(outbound.status)) throw err;
      outbound.status = 'failed';
      delete outbound.sendingSince;
      saveStore();
      paint(room);
      throw err;
    }
  }

  async function sendMessage({ text = '', files = [], reply = null } = {}) {
    const room = viewing ? rooms.get(viewing) : null;
    const caption = String(text || '').trim();
    const list = Array.isArray(files) ? files.filter(Boolean) : [];
    if (!room || (!caption && !list.length)) return;
    if (!room.open || !room.aes) throw new Error(`Waiting for ${room.peer}`);
    const { stubs, chunks, localByBid } = await prepareAttachmentPlan(list);
    kickRtc(room).catch(() => {});
    const sources = ensureSources(room);
    for (const file of chunks) {
      sources.set(file.bid, {
        bid: file.bid,
        parts: file.parts,
        name: file.name,
        mime: file.mime,
        file: file.file,
        size: file.size,
      });
    }
    const linked = replyMeta(room, reply);
    const plain = packPayload(caption, stubs, linked);
    const messageId = newMessageId();
    const outbound = {
      id: messageId,
      mine: true,
      text: caption,
      attachments: attachmentsFromStubs(stubs),
      at: Date.now(),
      status: 'sending',
      sendingSince: Date.now(),
      replyId: linked?.id || '',
      quote: linked?.quote || '',
      reactions: [],
      edited: false,
    };
    room.messages.push(outbound);
    saveStore();
    paint(room);
    scheduleStuckPaint(room);
    try {
      // The server holds the text until their tab confirms it (Delivered).
      await sendHeld(room, plain, messageId);
    } catch (err) {
      if (!isPendingSend(outbound.status)) throw err;
      outbound.status = 'failed';
      delete outbound.sendingSince;
      saveStore();
      paint(room);
      throw err;
    }
    try {
      for (const file of chunks) {
        for (let p = 0; p < file.parts; p += 1) {
          const start = p * CHUNK_RAW_BYTES;
          const end = Math.min(file.size, start + CHUNK_RAW_BYTES);
          const slice = new Uint8Array(await file.file.slice(start, end).arrayBuffer());
          if (p === 0 || (p + 1) % 2 === 0 || p + 1 === file.parts) {
            const label = chunks.length > 1
              ? `Sending ${file.name} · ${p + 1}/${file.parts}`
              : `Sending ${p + 1} / ${file.parts}…`;
            status(label);
            for (const att of outbound.attachments) {
              if (att.bid !== file.bid) continue;
              att.pending = true;
              att.parts = file.parts;
              att.got = p + 1;
            }
            paint(room);
          }
          await sendChunkReliable(room, file, p, slice);
        }
      }
      for (const stub of stubs) {
        if (!stub.pending || !stub.bid) continue;
        const local = localByBid.get(stub.bid);
        if (!local) continue;
        const url = URL.createObjectURL(local);
        for (let i = 0; i < outbound.attachments.length; i += 1) {
          const att = outbound.attachments[i];
          if (att.bid !== stub.bid) continue;
          if (att.url) URL.revokeObjectURL(att.url);
          att.n = stub.n;
          att.m = stub.m;
          att.url = url;
          keepImage(room, outbound, att, i, local);
          delete att.b;
          delete att.pending;
          delete att.bid;
          delete att.parts;
          delete att.got;
        }
      }
      await flushMedia();
      status('');
    } catch (err) {
      // The text was sent. File parts are live only: the file stays half sent
      // with a Continue button. Not throwing keeps the chat page from putting
      // the text back in the composer, which would send it twice.
      status(`${err.message || 'A file did not finish sending'}. Tap Continue when ${room.peer} is back.`);
    }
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
    // Already accepted. A replayed invite must not close the open chat.
    if (room.privateKey || room.aes) return;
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
    const sig = await signEpk(room.roomId, room.publicJwk, room.peer);
    return !!global.AirdChatWS?.send({
      type: 'enhanced_join',
      room_id: room.roomId,
      epk: room.publicJwk,
      sig,
      ...endpointMeta(),
    });
  }

  async function onRoom(msg) {
    const room = await ensureRoom(msg.room_id, msg.peer);
    if (!room.aes) room.open = false;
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
    for (const msg of room.messages || []) {
      for (const att of msg.attachments || []) {
        if (att.bid) tryCompleteBundle(room, att.bid);
      }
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
    kickRtc(room).catch(() => {});
    if (viewing === room.roomId) paint(room);
    global.AirdChatPage?.refreshList?.();
    status(`Enhanced Secure Chat with ${room.peer} is ready`);
    resendUnconfirmed(room);
  }

  async function decryptInbound(room, msg) {
    if (!room?.aes || !msg?.message_id) return;
    const already = room.messages?.find((item) => item.id === msg.message_id);
    if (already) {
      // Sender may be retrying after a lost receipt — re-ack without duplicating.
      if (!already.mine) {
        sendReceiptFast(room, msg.message_id, 'decrypted');
        if (viewing === room.roomId && document.visibilityState === 'visible') {
          sendReceiptFast(room, msg.message_id, 'seen');
        }
      }
      return;
    }
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: unb64(msg.iv) },
        room.aes,
        unb64(msg.ct),
      );
      const decoded = new TextDecoder().decode(plain);
      const parsed = parsePayload(decoded);
      if (parsed.op) {
        if (!room.seenCtl) room.seenCtl = new Set();
        const held = !LIVE_OPS.has(parsed.op);
        if (room.seenCtl.has(msg.message_id)) {
          // A resend after a lost receipt: confirm again so the server drops it.
          if (held) sendReceipt(room, msg.message_id, 'decrypted');
          return;
        }
        room.seenCtl.add(msg.message_id);
        if (held) sendReceipt(room, msg.message_id, 'decrypted');
        if (parsed.op === 'chunk') {
          await applyChunk(room, parsed);
        } else if (parsed.op === 'need') {
          await handleNeed(room, parsed);
        } else if (parsed.op === 'ask-need') {
          await handleAskNeed(room, parsed);
        } else if (parsed.op === 'rtc') {
          await handleRtcSignal(room, parsed);
          return;
        } else {
          applyOp(room, parsed);
        }
      } else {
        room.messages.push({
          id: msg.message_id,
          mine: false,
          text: parsed.text,
          gif: parsed.gif || null,
          attachments: attachmentsFromStubs(parsed.stored),
          at: Date.now(),
          status: 'decrypted',
          replyId: parsed.replyId || '',
          quote: parsed.quote || '',
          reactions: [],
          edited: false,
        });
        for (const row of parsed.stored || []) {
          if (row?.bid) {
            registerBundleStub(room, row);
            tryCompleteBundle(room, row.bid);
          }
        }
      }
      if (parsed.op === 'chunk') {
        /* part ack sent from applyChunk after the slice is stored */
      } else if (!parsed.op) {
        sendReceiptFast(room, msg.message_id, 'decrypted');
        if (viewing === room.roomId && document.visibilityState === 'visible') {
          sendReceiptFast(room, msg.message_id, 'seen');
          const last = room.messages[room.messages.length - 1];
          if (last) last.status = 'seen';
        } else {
          room.unread = Number(room.unread || 0) + 1;
        }
      }
      saveStore();
      if (viewing === room.roomId) paint(room);
      global.AirdChatPage?.refreshList?.();
    } catch (_) {
      status('Could not decrypt an Enhanced Secure Chat message');
    }
  }

  function chainInbound(roomId, work) {
    const prev = inboundChain.get(roomId) || Promise.resolve();
    const next = prev.then(() => work(), () => work());
    inboundChain.set(roomId, next);
    next.finally(() => {
      if (inboundChain.get(roomId) === next) inboundChain.delete(roomId);
    });
    return next;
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
    await chainInbound(roomId, () => decryptInbound(room, msg));
  }

  function receiptLabel(status) {
    // "delivered" is the server's receipt: it holds the message for their tab.
    // "Delivered" is shown only after their tab decrypts it.
    if (status === 'seen') return 'Seen';
    if (status === 'decrypted') return 'Delivered';
    if (status === 'delivered') return 'Sent';
    if (status === 'sending') return 'Sending…';
    if (status === 'failed') return 'Message not sent';
    return '';
  }

  function onReceipt(msg) {
    const pending = pendingDeliveries.get(msg.message_id);
    if (pending && msg.status === 'failed') {
      pending.settle(false, new Error('Not delivered'));
    } else if (pending) {
      const got = RECEIPT_RANK[msg.status] || 0;
      const need = Number(pending.minRank) || RECEIPT_RANK.delivered;
      if (got >= need) pending.settle(true);
    }
    const room = rooms.get(msg.room_id);
    const message = room?.messages?.find((item) => item.mine && item.id === msg.message_id);
    if (!message) return;
    const next = RECEIPT_RANK[msg.status] || 0;
    const cur = RECEIPT_RANK[message.status] || 0;
    if (next > cur) {
      message.status = msg.status;
      if (!isPendingSend(message.status)) delete message.sendingSince;
    }
    if (msg.device_id || msg.session_id) {
      message.ackedDevice = String(msg.device_id || message.ackedDevice || '');
      message.ackedSession = String(msg.session_id || message.ackedSession || '');
    }
    saveStore();
    if (viewing === room.roomId) {
      paint(room);
      scheduleStuckPaint(room);
    }
  }

  /**
   * The server names the room and message an error belongs to. Only that send
   * fails, and only a room the server no longer has is removed. Errors without
   * a name (an invite that could not start) are shown and change nothing else.
   */
  function onEnhancedError(msg) {
    const text = String(msg.message || 'Enhanced Secure Chat failed');
    const roomId = String(msg.room_id || '');
    const messageId = String(msg.message_id || '');
    if (messageId) {
      const err = new Error(text);
      // "not open" happens while a rejoin is still landing. Retry that.
      // gone / offline / full will not succeed on another attempt.
      err.final = msg.code === 'gone' || msg.code === 'offline' || msg.code === 'full';
      const pending = pendingDeliveries.get(messageId);
      if (pending) pending.settle(false, err);
      const partKey = chunkByMessage.get(messageId);
      const partWait = partKey ? pendingPartAcks.get(partKey) : null;
      if (partWait) partWait.settle(false, err);
      if (!pending && !partWait && roomId) failMessage(roomId, messageId, text);
    }
    if (roomId && msg.code === 'gone' && rooms.has(roomId)) {
      wipe(roomId, { reason: 'gone' });
      return;
    }
    // An invite the server refused: the sender has no room on screen, so a
    // status line would go unseen. Say it out loud.
    if (msg.code === 'invite' || (!roomId && !messageId)) {
      draftPeer = null;
      failUser(text);
      return;
    }
    if (!messageId) status(text);
  }

  function onPartAck(msg) {
    const bid = String(msg.bid || '');
    if (!bid || msg.part == null) return;
    const pending = pendingPartAcks.get(`${bid}:${msg.part}`);
    if (pending) pending.settle(true);
  }

  let typingTimer = null;

  function clearTyping() {
    emitView({ kind: 'typing', roomId: '', from: '' });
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
    emitView({ kind: 'typing', roomId: String(msg.room_id), from: String(who) });
    const el = document.getElementById('chatTypingStatus');
    if (!el) return;
    el.textContent = `${who} is typing…`;
    el.hidden = false;
    el.classList.remove('hidden');
    if (typingTimer) clearTimeout(typingTimer);
    typingTimer = setTimeout(clearTyping, 1600);
  }

  function rejoin() {
    publishSession();
    global.AirdChatWS?.send({ type: 'enhanced_pending', ...endpointMeta() });
    rooms.forEach((room) => {
      if (room.requested || !room.publicJwk) return;
      sendJoin(room).catch(() => {});
      if (room.open) kickRtc(room).catch(() => {});
    });
  }

  let ready = false;
  const queued = [];
  let handleChain = Promise.resolve();

  async function handle(msg) {
    if (!msg || !msg.type) return;
    const enhancedTypes = new Set([
      'enhanced_request', 'enhanced_room', 'enhanced_open', 'enhanced_msg',
      'enhanced_receipt', 'enhanced_part_ack', 'enhanced_typing', 'enhanced_ended',
      'enhanced_error', 'enhanced_pending_done',
    ]);
    if (enhancedTypes.has(msg.type) && !forThisSession(msg)) return;
    try {
      if (msg.type === 'enhanced_request') await onRequest(msg);
      else if (msg.type === 'enhanced_room') await onRoom(msg);
      else if (msg.type === 'enhanced_open') await onOpen(msg);
      else if (msg.type === 'enhanced_msg') await onMsg(msg);
      else if (msg.type === 'enhanced_receipt') onReceipt(msg);
      else if (msg.type === 'enhanced_part_ack') onPartAck(msg);
      else if (msg.type === 'enhanced_typing') onTyping(msg);
      else if (msg.type === 'enhanced_ended') {
        clearTyping();
        wipe(msg.room_id, { reason: msg.reason, by: msg.by, minutes: msg.minutes });
      }
      else if (msg.type === 'enhanced_pending_done') emitView({ kind: 'invites' });
      else if (msg.type === 'enhanced_error') onEnhancedError(msg);
      else if (msg.type === 'error' && msg.message === 'Message too large') {
        rejectPartAcks('Attachment chunk was too large');
        status('Attachment chunk was too large for chat — try again or update the app.');
      }
      else if (msg.type === 'chat_ws_open') rejoin();
    } catch (err) {
      status(err.message || 'Enhanced Secure Chat failed');
    }
  }

  const FAST_TYPES = new Set([
    'enhanced_receipt', 'enhanced_part_ack', 'enhanced_error', 'enhanced_typing',
  ]);

  function onEvent(msg) {
    if (!ready) {
      queued.push(msg);
      return;
    }
    // A file decrypt or key check on the chain used to hold the server ack
    // past the send timeout, so a message that was accepted showed as failed.
    if (msg && FAST_TYPES.has(msg.type)) {
      handle(msg).catch((err) => status(err.message || 'Enhanced Secure Chat failed'));
      return;
    }
    handleChain = handleChain
      .then(() => handle(msg))
      .catch((err) => status(err.message || 'Enhanced Secure Chat failed'));
  }

  async function boot() {
    touchAlive();
    global.setInterval(() => { touchAlive(); sweepDeadMedia().catch(() => {}); }, 10_000);
    global.AirdChatWS?.subscribe(onEvent);
    for (const row of loadStore()) {
      if (!row?.roomId) continue;
      if (row.requested) {
        rooms.set(row.roomId, {
          ...row,
          messages: (Array.isArray(row.messages) ? row.messages : []).map((message) => ({
            ...message,
            attachments: attachmentsFromPersisted(message.attachments),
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
            attachments: attachmentsFromPersisted(message.attachments),
          })),
          privateKey: await importPrivate(row.privateJwk),
          open: false,
        });
      } catch (_) { /* drop a corrupt tab entry */ }
    }
    try { await hydrateKeptImages(); } catch (_) { /* pictures stay as names */ }
    sweepDeadMedia().catch(() => {});
    ready = true;
    for (const msg of queued.splice(0)) await handle(msg);
    global.AirdChatWS?.connect();
    if (global.AirdChatWS?.isOpen()) rejoin();
    function wakeSession() {
      global.AirdChatWS?.wake?.('mobile-session');
      if (global.AirdChatWS?.isOpen()) rejoin();
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      wakeSession();
      if (!viewing) return;
      const room = rooms.get(viewing);
      if (!acknowledgeSeen(room)) return;
      saveStore();
      paint(room);
      global.AirdChatPage?.refreshList?.();
    });
    global.addEventListener('online', wakeSession);
    global.addEventListener('pageshow', wakeSession);
    const messages = document.getElementById('chatMessages');
    messages?.addEventListener('dragstart', (e) => {
      if (!viewing) return;
      if (e.target.closest('[data-enhanced="1"] .chat-enhanced-img, [data-enhanced="1"] .aird-chat-bubble')) e.preventDefault();
    });
    messages?.addEventListener('click', (e) => {
      if (!viewing) return;
      const btn = e.target.closest('[data-enhanced="1"] [data-act]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      onAction(btn.dataset.act, btn.dataset.id).catch((err) => status(err.message || 'Could not update the message'));
    }, true);
  }

  /** New UI hook: one room as plain data, without keys. */
  function roomView(room) {
    if (!room) return null;
    const now = Date.now();
    return {
      roomId: String(room.roomId || ''),
      peer: String(room.peer || ''),
      open: !!room.open,
      requested: !!room.requested,
      unread: Number(room.unread) || 0,
      rtcLink: !!room._rtcLink,
      messages: (room.messages || []).map((m) => {
        const since = Number(m.sendingSince) || Number(m.at) || 0;
        return {
          id: String(m.id || ''),
          mine: !!m.mine,
          text: String(m.text || ''),
          gif: m.gif || null,
          at: Number(m.at) || 0,
          status: String(m.status || ''),
          stuck: isStuckSending(m, now),
          stuckAt: m.mine && isPendingSend(m.status) && since ? since + STUCK_SEND_MS : 0,
          replyId: String(m.replyId || ''),
          quote: m.replyId ? (m.quote || quoteOf(findMsg(room, m.replyId)) || 'Message') : '',
          edited: !!m.edited,
          reactions: (m.reactions || []).map((r) => ({ emoji: String(r.emoji || ''), user: String(r.user || '') })),
          attachments: (m.attachments || []).map((a) => ({
            name: String(a.n || ''),
            mime: String(a.m || ''),
            url: String(a.url || ''),
            pending: !!a.pending,
            parts: Number(a.parts) || 0,
            got: Number(a.got) || 0,
            bid: String(a.bid || ''),
          })),
        };
      }),
    };
  }

  /** New UI hook: every room in this tab and the one being viewed. */
  function snapshot() {
    return { viewing, rooms: [...rooms.values()].map(roomView) };
  }

  /** New UI hook: edit one of my messages in the viewed room without contentEditable. */
  async function editText(id, html) {
    const room = viewing ? rooms.get(viewing) : null;
    const message = findMsg(room, id);
    if (!room || !message?.mine) return false;
    const raw = String(html || '');
    const clean = global.AirdChatE2E?.sanitizeHtml?.(raw) || raw.trim();
    const next = /<(strong|em|b|i|a|code|br)\b/i.test(clean) ? clean : plainChat(clean);
    const original = message.text || '';
    if (!plainChat(next) || (plainChat(next) === plainChat(original) && markSig(next) === markSig(original))) return false;
    await sendControl(room, { op: 'edit', i: id, t: next });
    message.text = next;
    message.edited = true;
    saveStore();
    paint(room);
    return true;
  }

  /** New UI hook: delete for everyone in the viewed room; the caller asks first. */
  async function removeMessage(id) {
    const room = viewing ? rooms.get(viewing) : null;
    const message = findMsg(room, id);
    if (!room || !message) return false;
    await sendControl(room, { op: 'delete', i: id });
    revokeMsgMedia(message);
    forgetMessageMedia(room.roomId, message.id);
    room.messages = room.messages.filter((item) => item.id !== id);
    saveStore();
    paint(room);
    return true;
  }

  global.AirdEnhancedSecure = {
    snapshot,
    room: (roomId) => roomView(rooms.get(roomId)),
    receiptLabel,
    edit: editText,
    remove: removeMessage,
    start,
    end,
    accept,
    decline,
    show,
    closeView,
    viewing: () => viewing,
    sessionId: () => SESSION_ID,
    deviceId: () => DEVICE_ID,
    sendText,
    sendMessage,
    sendGif,
    resumeBundle: (bid) => {
      const room = viewing ? rooms.get(viewing) : null;
      return resumeBundle(room, bid);
    },
    react,
    onAction,
    quoteOf,
    listHtml,
  };

  if (global.document.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', () => { boot().catch(() => {}); });
  } else {
    boot().catch(() => {});
  }
})(window);
