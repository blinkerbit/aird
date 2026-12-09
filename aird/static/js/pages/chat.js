import {
  attachAllowed,
  bindDropZone,
  asyncClipboardImageFiles,
  clipboardFiles,
  clipboardImageFiles,
  clipboardImageSrcs,
  clipboardOffersImage,
  completePath,
  createBrowsePicker,
  createPendingStore,
  fileFromImageSrc,
  filesApiUrl,
  formatRelPath,
  inlineImageSrc,
  joinRel,
  looksLikePath,
  normalizeRel,
  parsePathInput,
  restyleCompleted,
  sameBrowseValue,
  takePendingBrowseAttachAll,
} from '../chat-attach.js';
import { escapeHtml as esc, escapeCssAttrValue as cssEscape } from '../core/dom-safe.js';
import { klipyMediaUrl, klipyPage } from '../klipy-url.js';
import { armGif } from '../gif-run.js';
import { apiFetch } from '../core/http.js';
import { getXSRFToken } from '../core/xsrf.js';
import {
  collabMentionKey,
  hideCollabMentions,
  linkMentionTokens,
  openMentionToken,
  renderShelf,
  triggerFromToken,
  updateCollabMention,
} from '../chat-collab-mentions.js';
(function () {
  'use strict';

  const REACTIONS = ['👍', '❤️', '😂', '🎉'];
  let identityReady = Promise.resolve();
  const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'jpe', 'jif', 'jfif', 'png', 'gif', 'bmp', 'webp', 'tiff', 'tif', 'svg', 'ico', 'avif', 'heic', 'heif', 'dng', 'cr2', 'nef', 'arw', 'orf', 'rw2', 'raf', 'raw']);
  let pendingBrowseAttachQueue = takePendingBrowseAttachAll();
  let shareExtraUsers = [];
  const replyLabelCache = new Map();

  const qs = (sel) => document.querySelector(sel);
  const convList = qs('#chatConvList');
  const messagesEl = qs('#chatMessages');
  let stickToEnd = true;
  const tabId = `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let tabBus = null;
  try { tabBus = new BroadcastChannel('aird-chat-tabs'); } catch { tabBus = null; }
  function threadNearEnd() {
    if (!messagesEl) return true;
    return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
  }
  function scrollToEnd(force = false) {
    if (!messagesEl) return;
    if (!force && !stickToEnd) return;
    stickToEnd = true;
    const go = () => {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    };
    go();
    requestAnimationFrame(() => {
      go();
      requestAnimationFrame(go);
    });
  }
  globalThis.AirdChatThread = { near: () => stickToEnd, end: () => scrollToEnd(true) };
  const composer = qs('#chatComposer');
  const editor = qs('#chatEditor');
  const header = qs('#chatThreadHeader');
  const pinBar = qs('#chatPinBar');
  const startBtn = qs('#chatStartBtn');
  const newUserInput = qs('#chatNewUser');
  const userSuggest = qs('#chatUserSuggest');
  const fileInput = qs('#chatFileInput');
  const gifInput = qs('#chatGifInput');
  const browseModal = qs('#chatBrowseModal');
  const browseList = qs('#chatBrowseList');
  const browsePathEl = qs('#chatBrowsePath');
  const browseUp = qs('#chatBrowseUp');
  const browseClose = qs('#chatBrowseClose');
  const browseAttach = qs('#chatBrowseAttach');
  const browseBtn = qs('#chatBrowseBtn');
  const replyBar = qs('#chatReplyBar');
  const typingStatus = qs('#chatTypingStatus');
  const replyPreview = qs('#chatReplyPreview');
  const searchInput = qs('#chatSearch');
  const searchResults = qs('#chatSearchResults');
  const mentionSuggest = qs('#chatMentionSuggest');
  const layoutEl = qs('#chatLayout');
  const newBtn = qs('#chatNewBtn');
  const newPanel = qs('#chatNewPanel');
  const groupFields = qs('#chatNewGroupFields');
  const groupChipsEl = qs('#chatGroupChips');
  const groupCreateBtn = qs('#chatGroupCreate');
  const memberModal = qs('#chatMemberModal');
  const memberUserInput = qs('#chatMemberUser');
  const memberSuggest = qs('#chatMemberSuggest');
  let membersPopOpen = false;
  let membersPopFor = '';

  function runAsync(task, label) {
    Promise.resolve(typeof task === 'function' ? task() : task).catch((err) => {
      console.debug(label || 'chat async failed', err);
    });
  }

  function getPathSuggest() {
    let el = document.getElementById('chatPathSuggest');
    if (el) return el;
    if (!editor) return null;
    let wrap = editor.closest('.chat-editor-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'chat-editor-wrap';
      editor.before(wrap);
      wrap.appendChild(editor);
    }
    el = document.createElement('div');
    el.id = 'chatPathSuggest';
    el.className = 'chat-path-suggest';
    el.hidden = true;
    editor.before(el);
    return el;
  }

  const me = window.__AIRD_CHAT_USER__ || '';
  let activeConvId = null;

  function setActiveConvId(next) {
    activeConvId = next || null;
    globalThis.__AIRD_OPEN_CHAT__ = activeConvId || '';
    document.dispatchEvent(new CustomEvent('aird-chat-view'));
  }
  let enhancedSecureView = false;
  let conversations = [];
  let convFilter = '';
  let convFilterKeepId = '';
  let pins = [];
  let receipts = [];
  let replyToId = null;
  let pathSuggestHits = [];
  let pathSuggestIdx = 0;
  const pendingStore = createPendingStore();
  const pending = pendingStore.items;
  let userSearchTimer = null;
  let searchTimer = null;
  let searchSeq = 0;
  let pollTimer = null;
  let uploading = false;
  /** Active upload UI state — only painted while viewing this conversation. */
  let uploadProgressState = null;
  let voiceRecorder = null;
  let voiceStream = null;
  let voiceChunks = [];
  let voiceTimerId = null;
  let voiceStartedAt = 0;
  let voiceBlob = null;
  let voiceMime = '';
  let loadGen = 0;
  let typingTimer = null;
  let forwardMsgIds = [];
  let loadingOlder = false;
  let selectMode = false;
  const selectedIds = new Set();
  const selectBar = qs('#chatSelectBar');
  const selectCountEl = qs('#chatSelectCount');
  const selectForwardBtn = qs('#chatSelectForward');
  const selectDeleteBtn = qs('#chatSelectDelete');
  let hasOlder = false;
  let newMode = 'dm';
  let groupPicks = [];
  let keyWaitTimer = null;
  let keyWaitConv = '';
  const presence = {};
  /** In-tab thread cache so switching DMs/groups does not blank-reload every time. */
  const THREAD_CACHE_MAX = 500;
  const threadCache = new Map();

  function msgSortKey(msg) {
    return `${msg?.created_at || ''}\0${msg?.id || ''}`;
  }

  function sortMessages(list) {
    return [...list].sort((a, b) => (msgSortKey(a) < msgSortKey(b) ? -1 : msgSortKey(a) > msgSortKey(b) ? 1 : 0));
  }

  function cloneCachedMessage(msg) {
    if (!msg || !msg.id) return null;
    return {
      id: msg.id,
      conversation_id: msg.conversation_id,
      sender_username: msg.sender_username,
      sender_display_name: msg.sender_display_name,
      sender_id: msg.sender_id,
      msg_type: msg.msg_type,
      body: msg.body,
      metadata: (() => {
        try {
          return msg.metadata == null ? msg.metadata : structuredClone(msg.metadata);
        } catch (_) {
          try { return JSON.parse(JSON.stringify(msg.metadata)); } catch { return msg.metadata; }
        }
      })(),
      reply_to_id: msg.reply_to_id,
      edited_at: msg.edited_at,
      created_at: msg.created_at,
      reactions: Array.isArray(msg.reactions) ? msg.reactions.map((r) => ({ ...r })) : [],
      e2e: msg.e2e,
      file_url: msg.file_url,
      _mine: msg._mine,
      _e2e: msg._e2e,
      _decryptOk: msg._decryptOk,
    };
  }

  function messageHasBody(msg) {
    return !!String(msg?.body || '').trim();
  }

  function messageIsE2e(msg) {
    return !!(msg?.e2e || msg?._e2e || msg?.metadata?.e2e);
  }

  /** Server E2E rows keep body "". Never let those wipe a decrypted cache entry. */
  function mergeCachedMessage(prev, incoming) {
    if (!incoming) return prev || null;
    if (!prev) return incoming;
    const out = { ...incoming };
    if (!Array.isArray(out.reactions) && Array.isArray(prev.reactions)) {
      out.reactions = prev.reactions.map((r) => ({ ...r }));
    }
    if (messageIsE2e(incoming) || messageIsE2e(prev) || prev._decryptOk) {
      if (!messageHasBody(out) && messageHasBody(prev)) out.body = prev.body;
      if (prev._decryptOk) {
        out._decryptOk = true;
        out._e2e = true;
      } else if (prev._e2e && out._e2e == null) {
        out._e2e = prev._e2e;
      }
    } else if (!messageHasBody(out) && messageHasBody(prev)) {
      out.body = prev.body;
    }
    if (out._mine == null && prev._mine != null) out._mine = prev._mine;
    return out;
  }

  function cacheGet(convId) {
    return convId ? threadCache.get(convId) || null : null;
  }

  function cachePut(convId, {
    messages = [],
    pins: nextPins = [],
    receipts: nextReceipts = [],
    hasOlder: older = false,
  } = {}) {
    if (!convId) return;
    const cleaned = sortMessages(
      messages.map(cloneCachedMessage).filter(Boolean),
    ).slice(-THREAD_CACHE_MAX);
    threadCache.set(convId, {
      messages: cleaned,
      pins: Array.isArray(nextPins) ? nextPins.map((p) => ({ ...p })) : [],
      receipts: Array.isArray(nextReceipts) ? nextReceipts.map((r) => ({ ...r })) : [],
      hasOlder: !!older,
    });
  }

  function cacheUpsert(convId, msg) {
    if (!convId || !msg?.id) return;
    const cur = cacheGet(convId) || { messages: [], pins: [], receipts: [], hasOlder: false };
    const prev = cur.messages.find((m) => m.id === msg.id) || null;
    const next = cur.messages.filter((m) => m.id !== msg.id);
    next.push(mergeCachedMessage(prev, cloneCachedMessage(msg)));
    cachePut(convId, {
      messages: next,
      pins: cur.pins,
      receipts: cur.receipts,
      hasOlder: cur.hasOlder,
    });
  }

  function cacheRemove(convId, messageId) {
    const cur = cacheGet(convId);
    if (!cur || !messageId) return;
    cachePut(convId, {
      messages: cur.messages.filter((m) => m.id !== messageId),
      pins: cur.pins.filter((p) => String(p.message_id) !== String(messageId)),
      receipts: cur.receipts,
      hasOlder: cur.hasOlder,
    });
  }

  function cacheMergeOlder(convId, olderMsgs) {
    const cur = cacheGet(convId) || { messages: [], pins: [], receipts: [], hasOlder: true };
    const byId = new Map(cur.messages.map((m) => [m.id, m]));
    for (const msg of olderMsgs || []) {
      if (msg?.id) byId.set(msg.id, cloneCachedMessage(msg));
    }
    cachePut(convId, {
      messages: [...byId.values()],
      pins: cur.pins,
      receipts: cur.receipts,
      hasOlder: cur.hasOlder,
    });
  }

  async function fetchMessagesByIds(convId, ids) {
    const clean = [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
    const out = [];
    for (let i = 0; i < clean.length; i += 40) {
      const chunk = clean.slice(i, i + 40);
      const data = await api(
        `/api/chat/conversations/${convId}/messages?ids=${chunk.map(encodeURIComponent).join(',')}`,
      );
      out.push(...(data.messages || []));
    }
    return out;
  }

  async function repairThreadGaps(convId, messages) {
    const list = sortMessages(messages || []);
    if (list.length < 2) return list;
    const first = list[0].id;
    const last = list[list.length - 1].id;
    const idx = await api(
      `/api/chat/conversations/${convId}/messages?index=1&since_id=${encodeURIComponent(first)}&until_id=${encodeURIComponent(last)}&limit=500`,
    );
    const serverRows = idx.ids || [];
    const serverIds = serverRows.map((row) => row.id);
    const serverSet = new Set(serverIds);
    const have = new Set(list.map((m) => m.id));
    const missing = serverIds.filter((id) => !have.has(id));
    let merged = list;
    if (idx.complete) {
      merged = list.filter((m) => serverSet.has(m.id));
    }
    if (missing.length) {
      const fetched = await fetchMessagesByIds(convId, missing);
      const byId = new Map(merged.map((m) => [m.id, m]));
      for (const msg of fetched) {
        if (msg?.id) byId.set(msg.id, msg);
      }
      merged = [...byId.values()];
    }
    return sortMessages(merged);
  }

  function paintThreadMessages(msgs) {
    clearMessagesView();
    if (!msgs.length) {
      showEmptyThread();
      return;
    }
    // One recluster at the end — reclustering after every row was O(n²) on large chats.
    clusterObserver?.disconnect();
    clustering = true;
    try {
      for (const m of msgs) {
        tagMine(m);
        const day = dayKey(m.created_at);
        if (day && day !== lastDayKey()) {
          messagesEl.insertAdjacentHTML('beforeend', dateChipHtml(m.created_at));
        }
        messagesEl.insertAdjacentHTML('beforeend', messageHtml(m));
        bindMessageUi(messagesEl.lastElementChild);
      }
    } finally {
      clustering = false;
    }
    reclusterMessages();
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function lastMessageId() {
    const nodes = messagesEl?.querySelectorAll('[data-msg-id]');
    if (!nodes?.length) return '';
    // Skip local pending-* ids — they are not in the mailbox, and using them as
    // after_id used to re-pull the latest page and blank decrypted bubbles.
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const id = nodes[i].dataset.msgId || '';
      if (id && !id.startsWith('pending-')) return id;
    }
    return '';
  }

  function firstMessageId() {
    return messagesEl?.querySelector('[data-msg-id]')?.dataset.msgId || '';
  }

  async function syncNewMessages() {
    if (enhancedSecureView || !activeConvId || !messagesEl) return;
    const afterId = lastMessageId();
    const query = afterId ? `?after_id=${encodeURIComponent(afterId)}` : '';
    const data = await api(`/api/chat/conversations/${activeConvId}/messages${query}`);
    let added = false;
    let lastReadable = null;
    for await (const m of (data.messages || [])) {
      if (!messagesEl.querySelector(`[data-msg-id="${cssEscape(m.id)}"]`)) {
        await appendMessage(m);
        added = true;
        if (!m._e2e || m._decryptOk) lastReadable = m;
      } else {
        // Keep decrypted text in cache; only refresh metadata/reactions.
        seedMessageBody(m);
        await prepareMessage(m);
        cacheUpsert(activeConvId, m);
        const row = messagesEl.querySelector(`[data-msg-id="${cssEscape(m.id)}"]`);
        if (rowIsHollow(row) && messageHasBody(m)) await replaceMessage(m);
      }
    }
    await repairHollowBubbles();
    if (data.pins) {
      pins = data.pins;
      const cur = cacheGet(activeConvId);
      if (cur) cachePut(activeConvId, { ...cur, pins, receipts: data.receipts || cur.receipts });
      renderPins();
    }
    if (data.receipts) {
      receipts = data.receipts;
      const cur = cacheGet(activeConvId);
      if (cur) cachePut(activeConvId, { ...cur, receipts });
      refreshSeenIndicators();
    }
    if (added) {
      scrollToEnd(stickToEnd || Boolean(lastReadable));
      if (lastReadable) markRead(lastReadable);
    }
  }

  function setPollEnabled(on) {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!on || !activeConvId) return;
    const pull = () => {
      // Keep a slow pull even with WS open so other tabs / frozen sockets catch up.
      syncNewMessages().catch((err) => { console.debug('chat poll sync failed', err); });
    };
    pull();
    pollTimer = setInterval(pull, window.AirdChatWS?.isOpen() ? 3500 : 1000);
  }

  function apiUrl(path, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    if (method !== 'GET' || /[?&]_=/.test(path)) return path;
    return `${path}${path.includes('?') ? '&' : '?'}_=${Date.now()}`;
  }

  async function api(path, opts = {}) {
    const { _retry304, ...fetchOpts } = opts;
    const target = new URL(apiUrl(path, fetchOpts), globalThis.location.origin);
    if (target.origin !== globalThis.location.origin) throw new Error('Blocked request');
    const res = await apiFetch(`${target.pathname}${target.search}`, {
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        ...(fetchOpts.body && !(fetchOpts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      },
      ...fetchOpts,
    });
    if (res.status === 304) {
      if (_retry304) throw new Error('HTTP 304');
      return api(path, { ...opts, _retry304: true });
    }
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch { json = { error: text }; }
    if (!res.ok) throw new Error(json.error || text || `HTTP ${res.status}`);
    return json;
  }

  const E2E = window.AirdChatE2E;
  const e2ePlain = new Map();

  function memberAccepted(member) {
    return member?.accepted !== 0 && member?.accepted !== false;
  }

  function memberNames(conv) {
    return (conv?.members || []).filter(memberAccepted).map((m) => m.username).filter(Boolean);
  }

  function hideRequest() {
    qs('#chatRequest')?.classList.add('hidden');
  }

  function showRequest(conv) {
    const box = qs('#chatRequest');
    const text = qs('#chatRequestText');
    const actions = qs('#chatRequestActions');
    if (!box || !conv?.request) {
      hideRequest();
      return false;
    }
    box.classList.remove('hidden');
    composer?.classList.add('hidden');
    setE2eStatus('');
    stopKeyWait();
    if (conv.request === 'incoming') {
      text.textContent = conv.kind === 'dm'
        ? `${conv.peer_display_name || conv.peer_username || 'Someone'} wants to chat.`
        : `You were added to ${convTitle(conv)}.`;
      actions?.classList.remove('hidden');
    } else {
      text.textContent = `Waiting for ${conv.peer_display_name || conv.peer_username || 'them'} to accept.`;
      actions?.classList.add('hidden');
    }
    return true;
  }

  async function e2eReady(convId) {
    await identityReady;
    if (!E2E?.ready()) return false;
    try {
      const conv = conversations.find((c) => c.id === convId);
      const key = await E2E.ensureConversation(api, convId, memberNames(conv));
      if (key) {
        stopKeyWait();
        setE2eStatus('');
        return true;
      }
    } catch (err) {
      console.debug('e2e ready failed', err);
    }
    E2E.requestKeyShare?.(convId);
    startKeyWait(convId);
    setE2eStatus('Waiting for the chat key…');
    return false;
  }

  function setE2eStatus(text) {
    const el = qs('#chatE2eStatus');
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = text;
  }

  function stopKeyWait() {
    if (keyWaitTimer) {
      clearInterval(keyWaitTimer);
      keyWaitTimer = null;
    }
    keyWaitConv = '';
  }

  function onKeyWaitReady(ok) {
    if (!ok || !keyWaitConv) return;
    runAsync(() => reloadThreadAfterKey(keyWaitConv), 'reloadThreadAfterKey');
  }

  function onKeyWaitTick(watchConvId) {
    if (watchConvId !== activeConvId) {
      stopKeyWait();
      return;
    }
    E2E.requestKeyShare?.(watchConvId);
    e2eReady(watchConvId).then(onKeyWaitReady).catch((err) => console.debug('e2e wait retry failed', err));
  }

  function startKeyWait(convId) {
    if (keyWaitConv === convId && keyWaitTimer) return;
    stopKeyWait();
    keyWaitConv = convId;
    keyWaitTimer = setInterval(() => onKeyWaitTick(convId), 2500);
  }

  async function reloadThreadAfterKey(convId) {
    if (convId !== activeConvId) return;
    setE2eStatus('');
    await loadConversations();
    await openConversation(convId);
  }

  async function decryptPayload(convId, payload) {
    if (!payload || !E2E) return { html: '', decrypted: false };
    const tryDecrypt = async () => E2E.sanitizeHtml(await E2E.decrypt(convId, payload));
    try {
      return { html: await tryDecrypt(), decrypted: true };
    } catch (err) {
      console.debug('decrypt failed, retrying with ensureConversation', err);
      try {
        const conv = conversations.find((c) => c.id === convId);
        await E2E.ensureConversation(api, convId, memberNames(conv));
        return { html: await tryDecrypt(), decrypted: true };
      } catch {
        return {
          html: '<em class="chat-e2e-fail">Unable to decrypt on this device</em>',
          decrypted: false,
        };
      }
    }
  }

  async function prepareMessage(msg) {
    if (!msg) return msg;
    const blob = msg.metadata?.e2e;
    if (msg.e2e || blob) {
      const priorBody = messageHasBody(msg) ? msg.body : '';
      const cachedPlain = e2ePlain.get(msg.id);
      // Warm cache / switch-back: do not run AES again for rows we already have.
      if (priorBody && (msg._decryptOk || cachedPlain)) {
        msg._e2e = true;
        msg._decryptOk = true;
        if (!cachedPlain) e2ePlain.set(msg.id, priorBody);
        rememberMsgLabel(msg);
        return msg;
      }
      if (cachedPlain && !priorBody) {
        msg.body = cachedPlain;
        msg._e2e = true;
        msg._decryptOk = true;
        rememberMsgLabel(msg);
        return msg;
      }
      const result = await decryptPayload(msg.conversation_id, blob);
      if (result.decrypted && result.html) {
        msg.body = result.html;
        e2ePlain.set(msg.id, result.html);
        msg._decryptOk = true;
      } else if (priorBody) {
        // Keep whatever plaintext we already had — never blank a bubble on a
        // wake/tab sync when decrypt is slow or the ciphertext is missing.
        msg.body = priorBody;
        msg._decryptOk = true;
      } else if (cachedPlain) {
        msg.body = cachedPlain;
        msg._decryptOk = true;
      } else {
        msg.body = result.html || '';
        msg._decryptOk = false;
      }
      msg._e2e = true;
    }
    rememberMsgLabel(msg);
    return msg;
  }

  function rowBubbleContent(row) {
    return row?.querySelector?.(
      '.aird-chat-bubble-body .chat-msg-text, .aird-chat-bubble-body .chat-att, .aird-chat-bubble-body .chat-att-stack, .aird-chat-bubble-body .chat-klipy, .aird-chat-bubble-body .chat-collab-card, .aird-chat-bubble-body img, .aird-chat-bubble-body video, .aird-chat-bubble-body audio',
    );
  }

  function rowIsHollow(row) {
    if (!row || row.dataset.e2e !== '1') return false;
    if (row.classList.contains('is-merged-hidden')) return false;
    const bubble = row.querySelector('.aird-chat-bubble-body');
    if (!bubble) return true;
    return !rowBubbleContent(row);
  }

  function seedMessageBody(msg) {
    if (!msg?.id || messageHasBody(msg)) return msg;
    const plain = e2ePlain.get(msg.id);
    if (plain) {
      msg.body = plain;
      msg._e2e = true;
      msg._decryptOk = true;
      return msg;
    }
    const cached = cacheGet(msg.conversation_id || activeConvId)?.messages?.find((m) => m.id === msg.id);
    if (cached && messageHasBody(cached)) {
      msg.body = cached.body;
      msg._e2e = cached._e2e || msg._e2e || messageIsE2e(msg);
      msg._decryptOk = cached._decryptOk || true;
    }
    return msg;
  }

  /** Refill empty E2E bubbles left after a tab wake without a full reload. */
  async function repairHollowBubbles() {
    if (!messagesEl || enhancedSecureView || !activeConvId) return;
    const hollow = [...messagesEl.querySelectorAll('[data-msg-id][data-e2e="1"]')]
      .filter((row) => rowIsHollow(row));
    if (!hollow.length) return;
    for (const row of hollow) {
      const id = row.dataset.msgId;
      const cached = cacheGet(activeConvId)?.messages?.find((m) => m.id === id);
      const msg = cloneCachedMessage(cached) || {
        id,
        conversation_id: activeConvId,
        sender_username: row.dataset.sender || '',
        body: e2ePlain.get(id) || '',
        e2e: true,
        _e2e: true,
        created_at: row.dataset.createdAt || '',
        metadata: {},
      };
      seedMessageBody(msg);
      if (!messageHasBody(msg) && msg.metadata?.e2e) await prepareMessage(msg);
      if (!messageHasBody(msg) && e2ePlain.has(id)) {
        msg.body = e2ePlain.get(id);
        msg._decryptOk = true;
      }
      if (messageHasBody(msg)) await replaceMessage(msg);
    }
  }

  function extractMentions(html, conv) {
    const names = memberNames(conv).filter((n) => n !== me);
    if (E2E?.extractMentions) return E2E.extractMentions(html, names);
    return [];
  }

  function avatarHue(name) {
    let h = 0;
    const s = String(name || '');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.codePointAt(i)) >>> 0;
    return [250, 280, 200, 160, 30, 340, 220][h % 7];
  }

  function initials(name) {
    const s = String(name || '?').trim();
    if (!s) return '?';
    return s.slice(0, 2).toUpperCase();
  }

  function avatarHtml(name, extraClass, username, imageUrl, addPhoto) {
    const hue = avatarHue(name);
    const cls = extraClass ? ` ${extraClass}` : '';
    const letters = esc(initials(name));
    const who = String(username || '').trim();
    const src = imageUrl || (who ? `/api/avatar/${encodeURIComponent(who)}` : '');
    if (!src) {
      const action = addPhoto
        ? ' data-group-photo="1" role="button" tabindex="0" aria-label="Add group photo" title="Add group photo"'
        : ' aria-hidden="true"';
      return `<span class="chat-avatar${cls}" style="--chat-hue:${hue}"${action}>${letters}</span>`;
    }
    const label = who ? 'View profile photo' : 'View group photo';
    return `<span class="chat-avatar chat-avatar--photo${cls}" style="--chat-hue:${hue}" data-avatar-view="${esc(src)}" role="button" tabindex="0" aria-label="${label}" title="${label}"><img src="${esc(src)}" alt="" onerror="var p=this.parentElement;this.remove();if(p)p.removeAttribute('data-avatar-view')">${letters}</span>`;
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (sameDay) return time;
    return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${time}`;
  }

  function formatConvTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }
    if ((now - d) / 86400000 < 7) return d.toLocaleDateString([], { weekday: 'short' });
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  function messageStamp(iso) {
    const t = new Date(iso).getTime();
    return Number.isNaN(t) ? 0 : t;
  }

  function minuteKey(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}T${d.getHours()}:${d.getMinutes()}`;
  }

  function rowMergeable(row) {
    if (!row?.dataset?.msgId || row.classList.contains('chat-missed')) return false;
    if (row.querySelector('.chat-collab-card, .chat-forwarded, .chat-att-stack, .chat-reply-quote, .chat-upload-slot')) {
      return false;
    }
    if (row.querySelector('.chat-reactions:not(:empty)')) return false;
    const main = row.querySelector('.aird-chat-bubble-body');
    if (!main || main.querySelector('img, video, .chat-collab-card, .chat-att')) return false;
    return !!main.querySelector('.chat-msg-text');
  }

  function stashRowBody(row) {
    const text = row.querySelector('.chat-msg-text');
    if (text) row.dataset.bodyHtml = text.innerHTML;
  }

  function restoreRowBody(row) {
    if (!row.dataset.bodyHtml) return;
    const body = row.querySelector('.aird-chat-bubble-body');
    if (body) {
      body.innerHTML = `<div class="chat-msg-text">${row.dataset.bodyHtml}</div>`;
    }
    delete row.dataset.bodyHtml;
    row.classList.remove('is-merged-hidden');
  }

  function mergeRunIntoSingleBubble(run, group) {
    if (run.length < 2 || !run.every(rowMergeable)) return;
    run.forEach(stashRowBody);
    const leadBody = run[0].querySelector('.aird-chat-bubble-body');
    if (!leadBody) return;
    const parts = run.map((row) => {
      const html = row.dataset.bodyHtml || '';
      if (!html) return '';
      const mine = row.dataset.mine === '1' ? '1' : '0';
      return `<div class="chat-msg-text chat-msg-text--merged" data-merged-id="${esc(row.dataset.msgId || '')}" data-merged-mine="${mine}">${html}</div>`;
    }).filter(Boolean);
    leadBody.innerHTML = parts.join('');
    group.classList.add('chat-msg-run--merged');
    run.forEach((row, idx) => {
      if (idx > 0) row.classList.add('is-merged-hidden');
    });
  }

  function unwrapRuns() {
    messagesEl.querySelectorAll(':scope > .chat-msg-run').forEach((group) => {
      const rows = [...group.querySelectorAll(':scope > .chat-msg-row')];
      rows.forEach(restoreRowBody);
      group.classList.remove('chat-msg-run--merged');
      const tail = rows[rows.length - 1];
      const foot = group.querySelector(':scope > .chat-run-foot');
      if (tail && foot) {
        const stack = tail.querySelector('.chat-msg-stack');
        foot.querySelectorAll('.chat-msg-time, .chat-seen').forEach((node) => {
          (stack || tail).appendChild(node);
        });
      }
      if (rows.length) group.replaceWith(...rows);
      else group.remove();
    });
  }

  let clusterObserver = null;
  let clustering = false;

  function reclusterMessages(animateId) {
    if (!messagesEl || clustering) return;
    clustering = true;
    clusterObserver?.disconnect();
    try {
      reclusterMessagesNow(animateId);
    } finally {
      clustering = false;
      clusterObserver?.observe(messagesEl, { childList: true });
    }
  }

  function reclusterMessagesNow(animateId) {
    const seen = [...messagesEl.querySelectorAll('.chat-seen')];
    if (enhancedSecureView) seen.slice(0, -1).forEach((node) => node.remove());
    else seen.forEach((node) => node.remove());
    unwrapRuns();
    const rows = [...messagesEl.querySelectorAll(':scope > .chat-msg-row')];
    rows.forEach((row) => {
      row.classList.remove('is-lead', 'is-mid', 'is-tail', 'is-cont', 'is-coalescing', 'is-absorb');
    });
    let run = [];
    const flush = () => {
      if (run.length > 1) {
        run.forEach((row, idx) => {
          const first = idx === 0;
          const last = idx === run.length - 1;
          if (first) row.classList.add('is-lead');
          else row.classList.add('is-cont');
          if (!first && !last) row.classList.add('is-mid');
          if (last) row.classList.add('is-tail');
          if (!first && animateId && row.dataset.msgId === animateId) {
            row.classList.add('is-coalescing');
            run[idx - 1].classList.add('is-absorb');
          }
        });
        const group = document.createElement('div');
        const mine = run[0].classList.contains('chat-msg-row--mine');
        group.className = `chat-msg-run ${mine ? 'chat-msg-run--mine' : 'chat-msg-run--theirs'}`;
        run[0].before(group);
        run.forEach((row) => group.appendChild(row));
        const tail = run[run.length - 1];
        const foot = document.createElement('div');
        foot.className = 'chat-run-foot';
        tail.querySelectorAll('.chat-msg-time, .chat-seen').forEach((node) => foot.appendChild(node));
        if (foot.childNodes.length) group.appendChild(foot);
        mergeRunIntoSingleBubble(run, group);
      }
      run = [];
    };
    const nodes = [...messagesEl.children];
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      const row = el.classList?.contains('chat-msg-row') && el.dataset.sender && el.dataset.ts ? el : null;
      const prev = run[run.length - 1];
      const gap = row && prev ? Number(row.dataset.ts) - Number(prev.dataset.ts) : Infinity;
      const blocked = row && prev && nodes.slice(nodes.indexOf(prev) + 1, i).some((node) => (
        node.classList?.contains('chat-day') || node.classList?.contains('chat-msg-row')
      ));
      const prevMinute = prev?.dataset.minute || minuteKey(prev?.dataset.createdAt || '');
      const rowMinute = row?.dataset.minute || minuteKey(row?.dataset.createdAt || '');
      const joins = row && prev
        && !blocked
        && prev.dataset.sender === row.dataset.sender
        && prev.dataset.mine === row.dataset.mine
        && gap >= 0
        && prevMinute
        && prevMinute === rowMinute;
      if (!joins) flush();
      if (row) run.push(row);
    }
    flush();
    placeReceipt();
  }

  if (messagesEl) {
    clusterObserver = new MutationObserver(() => reclusterMessages());
    clusterObserver.observe(messagesEl, { childList: true });
  }

  function dayKey(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toDateString();
  }

  function dateLabel(iso) {
    const key = dayKey(iso);
    if (!key) return '';
    const now = new Date();
    if (key === now.toDateString()) return 'Today';
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (key === y.toDateString()) return 'Yesterday';
    return new Date(iso).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function dateChipHtml(iso) {
    const key = dayKey(iso);
    if (!key) return '';
    return `<div class="chat-day" data-day="${esc(key)}">${esc(dateLabel(iso))}</div>`;
  }

  function lastDayKey() {
    const days = messagesEl?.querySelectorAll('.chat-day');
    if (!days?.length) return '';
    return days[days.length - 1].dataset.day || '';
  }

  function setMobileView(view) {
    if (!layoutEl) return;
    layoutEl.classList.toggle('chat-layout--thread', view === 'thread');
    layoutEl.classList.toggle('chat-layout--list', view !== 'thread');
  }

  function tagMine(msg) {
    msg._mine = msg.sender_username === me;
    return msg;
  }

  function memberLabel(member, fallback) {
    if (!member) return fallback || '';
    return member.display_name || member.username || fallback || '';
  }

  function userLabel(username, conv) {
    const name = username || '';
    const members = conv?.members || conversations.flatMap((c) => c.members || []);
    const hit = members.find((m) => m.username === name);
    return memberLabel(hit, name);
  }

  function convTitle(c) {
    if (!c) return '';
    if (c.kind === 'group') return c.title || 'Group';
    return c.peer_display_name || c.peer_username || 'Chat';
  }

  function isOnlineUser(username) {
    if (Object.hasOwn(presence, username)) return presence[username];
    const conv = conversations.find((c) => (c.members || []).some((m) => m.username === username && m.online));
    return !!conv?.members?.some((m) => m.username === username && m.online);
  }

  function threadSubtitle(conv) {
    const mutedSuffix = conv.muted ? ' · muted' : '';
    if (conv.kind === 'group') {
      const n = (conv.members || []).length;
      const on = (conv.members || []).filter((m) => m.online || isOnlineUser(m.username)).length;
      return `${n} members · ${on} online${mutedSuffix}`;
    }
    const on = isOnlineUser(conv.peer_username);
    return `${on ? 'Online' : 'Direct message'}${mutedSuffix}`;
  }

  function connectedFriends() {
    const found = new Map();
    conversations.forEach((conv) => {
      if (conv.kind !== 'dm' || conv.request) return;
      const username = conv.peer_username;
      if (!username || username === me) return;
      found.set(username, conv.peer_display_name || username);
    });
    return [...found.entries()].map(([username, label]) => ({ username, label }));
  }

  function closeMembersPop() {
    membersPopOpen = false;
    qs('#chatMembersPop')?.setAttribute('hidden', '');
  }

  function renderMembersPop(conv) {
    const pop = qs('#chatMembersPop');
    if (!pop || !conv || conv.kind !== 'group') return;
    const members = conv.members || [];
    const taken = new Set(members.map((m) => m.username));
    const friends = connectedFriends().filter((friend) => !taken.has(friend.username));
    const rows = members.map((member) => {
      const label = memberLabel(member, member.username);
      const pending = Number(member.accepted ?? 1) === 0;
      const online = !pending && (member.online || isOnlineUser(member.username));
      const state = pending ? 'Invited' : (online ? 'Online' : '');
      return `<li class="chat-member-row">${avatarHtml(label, 'chat-member-avatar', member.username)}<span class="chat-member-name">${esc(label)}</span>${state ? `<span class="chat-member-state${online ? ' is-on' : ''}">${state}</span>` : ''}</li>`;
    }).join('');
    pop.innerHTML = `<p class="chat-members-label">In this group</p><ul class="chat-members-list">${rows}</ul><label class="chat-members-add"><span>Add a friend</span><input id="chatMemberFriend" type="text" placeholder="Someone you chat with" autocomplete="off"></label><div id="chatMemberFriendList" class="chat-members-picks"></div><p id="chatMemberFriendMsg" class="chat-members-msg" hidden></p>`;
    const input = qs('#chatMemberFriend');
    const paint = () => {
      const list = qs('#chatMemberFriendList');
      if (!list) return;
      const query = (input?.value || '').trim().toLowerCase();
      const picks = friends.filter((friend) => !query || friend.username.toLowerCase().includes(query) || friend.label.toLowerCase().includes(query)).slice(0, 8);
      if (!picks.length) {
        list.innerHTML = `<p class="chat-members-empty">${friends.length ? 'No matching friend' : 'You can add people you already chat with.'}</p>`;
        return;
      }
      list.innerHTML = picks.map((friend) => `<button type="button" data-add-friend="${esc(friend.username)}">${esc(friend.label)}</button>`).join('');
      list.querySelectorAll('[data-add-friend]').forEach((button) => {
        button.addEventListener('click', () => {
          addMember(conv, button.dataset.addFriend).catch((err) => {
            const msg = qs('#chatMemberFriendMsg');
            if (!msg) return;
            msg.hidden = false;
            msg.textContent = err.message || 'Could not add that person';
          });
        });
      });
    };
    input?.addEventListener('input', paint);
    input?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      const query = input.value.trim().toLowerCase();
      const hit = friends.find((friend) => friend.username.toLowerCase() === query || friend.label.toLowerCase() === query);
      const msg = qs('#chatMemberFriendMsg');
      if (!hit) {
        if (msg) {
          msg.hidden = false;
          msg.textContent = 'You can only add someone you are connected with.';
        }
        return;
      }
      addMember(conv, hit.username).catch((err) => {
        if (!msg) return;
        msg.hidden = false;
        msg.textContent = err.message || 'Could not add that person';
      });
    });
    paint();
  }

  function openMembersPop(conv, focusAdd) {
    if (!conv || conv.kind !== 'group') return;
    membersPopOpen = true;
    membersPopFor = conv.id;
    renderMembersPop(conv);
    qs('#chatMembersPop')?.removeAttribute('hidden');
    if (focusAdd) qs('#chatMemberFriend')?.focus();
  }

  let groupPhotoConvId = '';

  function canEditGroup(conv) {
    return conv?.kind === 'group' && !conv.request;
  }

  function applyGroupProfile(conv) {
    if (!conv?.id) return;
    let row = conversations.find((c) => c.id === conv.id);
    if (!row) {
      row = conv;
      conversations.unshift(row);
    } else if (row !== conv) {
      if (typeof conv.title === 'string') row.title = conv.title;
      if (typeof conv.avatar_url === 'string') row.avatar_url = conv.avatar_url;
      if (conv.updated_at) row.updated_at = conv.updated_at;
    }
    if (row.kind === 'group') {
      const title = row.title || 'Group';
      row.peer_username = title;
      row.peer_display_name = title;
    }
    if (activeConvId === row.id && !enhancedSecureView) setThreadHeader(row);
    renderConvList();
  }

  function pickGroupPhoto(conv) {
    groupPhotoConvId = conv.id;
    qs('#chatGroupPhoto')?.click();
  }

  async function saveGroupPhoto(conv, file) {
    const body = new FormData();
    body.append('avatar', file);
    const data = await api(`/api/chat/conversations/${conv.id}/avatar`, { method: 'POST', body });
    applyGroupProfile(data.conversation || conv);
  }

  function startGroupRename(conv) {
    const current = convTitle(conv);
    const titleBtn = conv.id === activeConvId ? qs('#chatGroupTitleBtn') : null;
    const send = (title) => api(`/api/chat/conversations/${conv.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }).then((data) => applyGroupProfile(data.conversation || { ...conv, title }))
      .catch((err) => {
        alert(err.message || 'Could not rename the group');
        if (conv.id === activeConvId) setThreadHeader(conv);
      });
    if (!titleBtn) {
      const next = window.prompt('Group name', current);
      if (next == null) return;
      const title = next.trim();
      if (!title || title === current) return;
      send(title);
      return;
    }
    const input = document.createElement('input');
    input.className = 'chat-group-name-input';
    input.value = current;
    input.maxLength = 80;
    input.setAttribute('aria-label', 'Group name');
    titleBtn.replaceWith(input);
    let done = false;
    let armed = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      const title = input.value.trim();
      if (!save || !title || title === current) {
        setThreadHeader(conv);
        return;
      }
      send(title);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => {
      if (armed) finish(true);
    });
    setTimeout(() => {
      if (done) return;
      armed = true;
      input.focus();
      input.select();
    }, 0);
  }

  function setThreadHeader(conv) {
    if (!header) return;
    if (!conv || conv.id !== membersPopFor) membersPopOpen = false;
    const restorePop = membersPopOpen && conv?.kind === 'group';
    const typed = restorePop ? (qs('#chatMemberFriend')?.value || '') : '';
    const focusAdd = restorePop && document.activeElement?.id === 'chatMemberFriend';
    if (!conv) {
      header.innerHTML = '<div class="chat-empty chat-empty--head"><p>Select a conversation</p></div>';
      return;
    }
    const title = convTitle(conv);
    const sub = threadSubtitle(conv);
    const dot = conv.kind === 'dm' && isOnlineUser(conv.peer_username)
      ? '<span class="chat-online-dot" title="Online"></span>'
      : '';
    const lock = '<span class="chat-e2e-lock" title="End-to-end encrypted">🔒</span>';
    const editable = canEditGroup(conv);
    const groupActs = conv.kind === 'group'
      ? `${editable ? `<button type="button" id="chatRenameGroupBtn">Rename group</button><button type="button" id="chatGroupPhotoBtn">${conv.avatar_url ? 'Change group photo' : 'Add group photo'}</button>` : ''}<button type="button" id="chatAddMemberBtn">Add member</button><button type="button" id="chatLeaveBtn" class="is-danger">Leave group</button>`
      : '';
    const callBtns = globalThis.__AIRD_CALLS_ENABLED__
      ? (globalThis.AirdChatCalls?.headerCallButtonsHtml?.()
        || '<button type="button" id="chatVoiceCallBtn" class="chat-call-btn" title="Voice call" aria-label="Voice call">Voice</button><button type="button" id="chatVideoCallBtn" class="chat-call-btn" title="Video call" aria-label="Video call">Video</button>')
      : '';
    const face = conv.kind === 'dm' ? conv.peer_username : '';
    const groupPic = conv.kind === 'group' ? (conv.avatar_url || '') : '';
    const titleHtml = editable
      ? `<button type="button" class="chat-thread-title" id="chatGroupTitleBtn" title="Rename group">${esc(title)}</button> ${lock}`
      : `<div class="chat-thread-title">${esc(title)} ${lock}</div>`;
    const subHtml = conv.kind === 'group'
      ? `<div class="chat-members-anchor"><button type="button" class="chat-thread-sub chat-members-btn" id="chatMembersBtn">${esc(sub)}</button><div class="chat-members-pop" id="chatMembersPop" hidden></div></div>`
      : `<div class="chat-thread-sub">${esc(sub)}</div>`;
    header.innerHTML = `<button type="button" class="chat-back" id="chatBackBtn" aria-label="Back to conversations"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg></button><span class="chat-avatar-wrap">${avatarHtml(title, '', face, groupPic, editable && !groupPic)}${dot}</span><div class="chat-thread-head-main">${titleHtml}${subHtml}</div>
      <div class="chat-thread-actions">
        ${callBtns}
        <details class="chat-head-more">
          <summary aria-label="Conversation actions">⋯</summary>
          <div class="chat-head-menu">
            <button type="button" id="chatMuteBtn">${conv.muted ? 'Unmute' : 'Mute'}</button>
            ${conv.kind === 'dm' && conv.peer_username ? '<button type="button" id="chatEnhancedSecureBtn">Enhanced Secure Chat</button>' : ''}
            ${conv.kind === 'dm' ? '<button type="button" id="chatRemoveContactBtn" class="is-danger">Remove contact</button>' : ''}
            ${groupActs}
            <button type="button" id="chatDeleteConvBtn" class="is-danger">Delete conversation</button>
          </div>
        </details>
      </div>`;
    qs('#chatBackBtn')?.addEventListener('click', () => setMobileView('list'));
    qs('#chatMuteBtn')?.addEventListener('click', (event) => {
      event.preventDefault();
      qs('.chat-head-more')?.removeAttribute('open');
      toggleMute(conv).catch((e) => alert(e.message));
    });
    qs('#chatEnhancedSecureBtn')?.addEventListener('click', () => {
      qs('.chat-head-more')?.removeAttribute('open');
      window.AirdEnhancedSecure?.start(conv.peer_username);
    });
    qs('#chatMembersBtn')?.addEventListener('click', (event) => {
      event.stopPropagation();
      if (membersPopOpen) closeMembersPop();
      else openMembersPop(conv);
    });
    qs('#chatMembersPop')?.addEventListener('click', (event) => event.stopPropagation());
    qs('#chatGroupTitleBtn')?.addEventListener('click', () => startGroupRename(conv));
    qs('#chatRenameGroupBtn')?.addEventListener('click', () => {
      qs('.chat-head-more')?.removeAttribute('open');
      startGroupRename(conv);
    });
    qs('#chatGroupPhotoBtn')?.addEventListener('click', () => {
      qs('.chat-head-more')?.removeAttribute('open');
      pickGroupPhoto(conv);
    });
    qs('[data-group-photo]')?.addEventListener('click', () => pickGroupPhoto(conv));
    qs('#chatAddMemberBtn')?.addEventListener('click', () => {
      qs('.chat-head-more')?.removeAttribute('open');
      openMembersPop(conv, true);
    });
    if (restorePop) {
      openMembersPop(conv, focusAdd);
      const input = qs('#chatMemberFriend');
      if (input && typed) {
        input.value = typed;
        input.dispatchEvent(new Event('input'));
      }
    }
    qs('#chatLeaveBtn')?.addEventListener('click', () => leaveGroup(conv).catch((e) => alert(e.message)));
    qs('#chatRemoveContactBtn')?.addEventListener('click', () => {
      qs('.chat-head-more')?.removeAttribute('open');
      removeContact(conv).catch((e) => alert(e.message));
    });
    qs('#chatDeleteConvBtn')?.addEventListener('click', () => {
      qs('.chat-head-more')?.removeAttribute('open');
      deleteConversation(conv).catch((e) => alert(e.message));
    });
  }

  async function toggleMute(conv) {
    const next = !conv.muted;
    const data = await api(`/api/chat/conversations/${conv.id}/mute`, {
      method: 'POST',
      body: JSON.stringify({ muted: next }),
    });
    const muted = typeof data.muted === 'boolean' ? data.muted : next;
    conv.muted = muted;
    const row = conversations.find((c) => c.id === conv.id);
    if (row) row.muted = muted;
    setThreadHeader(conv);
    renderConvList();
  }

  function openAddMember() {
    qs('.chat-head-more')?.removeAttribute('open');
    if (memberUserInput) memberUserInput.value = '';
    memberSuggest?.classList.add('hidden');
    memberModal?.showModal();
    memberUserInput?.focus();
  }

  async function addMember(conv, username) {
    conv = conv || activeConv();
    const name = (username || memberUserInput?.value || '').trim();
    if (!conv || !name) return;
    try {
      await api(`/api/chat/conversations/${conv.id}/members`, {
        method: 'POST',
        body: JSON.stringify({ username: name }),
      });
    } catch (err) {
      const msg = qs('#chatMemberFriendMsg');
      if (msg) {
        msg.hidden = false;
        msg.textContent = err.message || 'Could not add that person';
        return;
      }
      throw err;
    }
    memberModal?.close();
    membersPopOpen = true;
    membersPopFor = conv.id;
    await loadConversations();
    const updated = conversations.find((c) => c.id === conv.id);
    setThreadHeader(updated || conv);
    try { await e2eReady(conv.id); } catch (err) { console.debug('e2e ready after addMember failed', err); }
  }

  async function removeContact(conv) {
    if (!conv?.id || conv.kind !== 'dm') return;
    if (!confirm('Remove this contact? The conversation is removed for both of you. Either of you can send a new chat request, and the other person has to approve before you can chat again.')) return;
    await deleteConversation(conv, { confirmed: true });
  }

  async function deleteConversation(conv, opts) {
    if (!conv?.id) return;
    if (!opts?.confirmed) {
      const prompt = conv.kind === 'dm'
        ? 'Delete this conversation? It is removed for both of you. A new chat request is required to message again.'
        : 'Delete this conversation for everyone?';
      if (!confirm(prompt)) return;
    }
    await api(`/api/chat/conversations/${encodeURIComponent(conv.id)}`, { method: 'DELETE' });
    if (activeConvId === conv.id) {
      setActiveConvId(null);
      composer?.classList.add('hidden');
      setThreadHeader(null);
      clearMessagesView();
      showEmptyThread();
      setMobileView('list');
      history.replaceState(null, '', location.pathname);
    }
    await loadConversations();
  }

  async function leaveGroup(conv) {
    if (!confirm('Leave this group?')) return;
    await api(`/api/chat/conversations/${conv.id}/members?username=${encodeURIComponent(me)}`, { method: 'DELETE' });
    setActiveConvId(null);
    composer?.classList.add('hidden');
    setThreadHeader(null);
    clearMessagesView();
    showEmptyThread();
    setMobileView('list');
    history.replaceState(null, '', location.pathname);
    await loadConversations();
  }

  function showEmptyThread() {
    if (!messagesEl) return;
    stopAllVoicePlayback();
    messagesEl.innerHTML = '<div class="chat-empty"><div class="chat-empty-icon" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div><p>No messages yet</p><p class="chat-empty-hint">Say hello.</p></div>';
  }

  function clearMessagesView() {
    if (!messagesEl) return;
    stopAllVoicePlayback();
    messagesEl.innerHTML = '';
  }

  function convListPreview(c) {
    if (c.request === 'incoming') return 'Chat request';
    if (c.request === 'outgoing') return 'Waiting for acceptance';
    return esc(c.last_preview || 'No messages yet');
  }

  function requestPill(c) {
    if (c.request === 'incoming') return '<span class="chat-request-pill">Request</span>';
    if (c.request === 'outgoing') return '<span class="chat-request-pill chat-request-pill--wait">Pending</span>';
    return '';
  }

  function openConvFromList(id) {
    if (!id) return;
    runAsync(() => openConversation(id), 'openConversation');
  }

  function convMatchesQuery(c, query) {
    const q = query.toLowerCase();
    const bits = [
      convTitle(c),
      c.peer_username || '',
      c.title || '',
      c.last_preview || '',
      ...(c.members || []).map((m) => m.username || ''),
    ];
    return bits.join('\n').toLowerCase().includes(q);
  }

  let convListMarkup = '';

  function renderConvList() {
    if (!convList) return;
    const enhancedHtml = window.AirdEnhancedSecure?.listHtml?.() || '';
    const shown = convFilter
      ? conversations.filter((c) => c.id === convFilterKeepId || convMatchesQuery(c, convFilter))
      : conversations;
    const html = (!shown.length && !enhancedHtml)
      ? (convFilter
        ? '<li class="p-3 text-sm opacity-50 text-center">No matches</li>'
        : '<li class="p-3 text-sm opacity-50 text-center">No conversations yet</li>')
      : enhancedHtml + shown.map((c) => {
      const active = !enhancedSecureView && c.id === activeConvId ? ' active' : '';
      const badge = c.unread ? `<span class="badge badge-primary badge-xs">${c.unread}</span>` : '';
      const preview = convListPreview(c);
      const title = convTitle(c);
      const on = c.kind === 'dm' && isOnlineUser(c.peer_username);
      const dot = on ? '<span class="chat-online-dot chat-online-dot--list"></span>' : '';
      const mute = c.muted ? ' <span class="opacity-40">🔇</span>' : '';
      const when = formatConvTime(c.updated_at);
      const moreItems = [
        c.kind === 'dm' && c.peer_username
          ? `<button type="button" data-enhanced-peer="${esc(c.peer_username)}">Enhanced Secure Chat</button>`
          : '',
        canEditGroup(c)
          ? `<button type="button" data-rename-group="${esc(c.id)}">Rename group</button><button type="button" data-group-photo="${esc(c.id)}">${c.avatar_url ? 'Change group photo' : 'Add group photo'}</button>`
          : '',
        c.kind === 'dm'
          ? `<button type="button" class="is-danger" data-remove-contact="${esc(c.id)}">Remove contact</button>`
          : '',
        `<button type="button" class="is-danger" data-delete-conv="${esc(c.id)}">Delete conversation</button>`,
      ].filter(Boolean).join('');
      const more = `<details class="chat-conv-more"><summary aria-label="More">⋯</summary><div class="chat-head-menu">${moreItems}</div></details>`;
      const face = c.kind === 'dm' ? c.peer_username : '';
      const groupPic = c.kind === 'group' ? (c.avatar_url || '') : '';
      return `<li class="chat-conv-row"><a href="#" class="chat-conv-item${active}${c.request ? ' is-request' : ''}" data-id="${esc(c.id)}">${avatarHtml(title, '', face, groupPic)}${dot}<span class="chat-conv-main"><span class="chat-conv-top"><span class="chat-conv-name">${esc(title)}${mute}</span><span class="chat-conv-meta">${when}${badge}</span></span><span class="chat-conv-preview">${requestPill(c)}${preview}</span></span></a>${more}</li>`;
    }).join('');
    if (html === convListMarkup) return;
    convListMarkup = html;
    convList.innerHTML = html;
  }

  function mergeConvMemberPresence(conv) {
    for (const m of conv.members || []) {
      if (typeof m.online === 'boolean') presence[m.username] = m.online;
    }
  }

  let previewsRunning = false;
  let previewsAgain = false;

  async function fillEncryptedPreviews() {
    if (previewsRunning) {
      previewsAgain = true;
      return;
    }
    previewsRunning = true;
    try {
      do {
        previewsAgain = false;
        await identityReady;
        if (!E2E?.ready()) return;
        const snapshot = conversations;
        await Promise.all(snapshot.map(async (c) => {
          if (!c.last_e2e || c.request) return;
          try {
            const result = await decryptPayload(c.id, c.last_e2e);
            if (!result.decrypted) return;
            const tmp = document.createElement('div');
            tmp.innerHTML = result.html;
            const text = (tmp.innerText || '').trim();
            if (text) c.last_preview = text.slice(0, 80);
          } catch (err) { console.debug('conv preview decrypt failed', err); }
        }));
        renderConvList();
      } while (previewsAgain);
    } finally {
      previewsRunning = false;
    }
  }

  async function loadConversations() {
    const data = await api('/api/chat/conversations');
    conversations = data.conversations || [];
    conversations.forEach(mergeConvMemberPresence);
    renderConvList();
    // Previews decrypt in the background so the list and thread never wait on key fetches.
    runAsync(() => fillEncryptedPreviews(), 'fillEncryptedPreviews');
    runAsync(() => updateNavBadge(), 'updateNavBadge');
  }

  function attOpenUrl(att, msg, index) {
    if (att?.share_url) return att.share_url;
    return fileUrl(msg, index);
  }

  function fileUrl(msg, index = 0) {
    const base = msg.file_url || `/api/chat/conversations/${msg.conversation_id}/messages/${msg.id}/file`;
    return index ? `${base}?i=${index}` : base;
  }

  function msgAttachments(msg) {
    const meta = msg.metadata || {};
    if (Array.isArray(meta.attachments) && meta.attachments.length) return meta.attachments;
    if (meta.owner_rel) return [meta];
    return [];
  }

  function isFolderAtt(att) {
    return att?.media_kind === 'folder';
  }

  function isGifAtt(att, msg) {
    if (att?.media_kind === 'gif' || msg?.msg_type === 'gif') return true;
    return String(att?.original_name || '').toLowerCase().endsWith('.gif');
  }

  function isVoiceAtt(att) {
    if (!att) return false;
    if (att.media_kind === 'voice') return true;
    const name = String(att.original_name || att.name || '').toLowerCase();
    const stem = name.replace(/\.[^.]+$/, '');
    const ext = name.split('.').pop();
    const audioExt = new Set(['m4a', 'mp4', 'aac', 'mp3', 'ogg', 'opus', 'webm', 'wav', 'flac']);
    return stem.startsWith('voice_') && audioExt.has(ext);
  }

  function isImageAtt(att, msg) {
    if (isFolderAtt(att) || isVoiceAtt(att)) return false;
    const kind = att?.media_kind || (msg?.msg_type === 'gif' ? 'gif' : '');
    if (kind === 'image' || kind === 'gif') return true;
    const name = String(att?.original_name || '').toLowerCase();
    const ext = name.split('.').pop();
    return IMAGE_EXTS.has(ext);
  }

  function formatVoiceClock(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(n / 60);
    const s = n % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  const VOICE_PLAY_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  const VOICE_PAUSE_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';
  let activeVoiceAudio = null;

  function pauseOtherVoice(except) {
    if (activeVoiceAudio && activeVoiceAudio !== except) {
      activeVoiceAudio.pause();
    }
    activeVoiceAudio = except?.paused === false ? except : (except || null);
  }

  function stopAllVoicePlayback() {
    if (activeVoiceAudio) {
      activeVoiceAudio.pause();
      activeVoiceAudio = null;
    }
    messagesEl?.querySelectorAll('.chat-voice audio').forEach((audio) => {
      try { audio.pause(); } catch { /* ignore */ }
    });
  }

  function voicePlayerHtml(msg, att, index) {
    const src = fileUrl(msg, index);
    return `<div class="chat-voice" data-voice="1">`
      + `<button type="button" class="chat-voice-play" aria-label="Play voice message">${VOICE_PLAY_SVG}</button>`
      + `<input type="range" class="chat-voice-seek" min="0" max="0" value="0" step="0.01" aria-label="Seek">`
      + `<span class="chat-voice-time">0:00</span>`
      + `<audio preload="metadata" controls controlslist="nodownload" tabindex="-1" aria-hidden="true" src="${esc(src)}"></audio>`
      + `</div>`;
  }

  function canSaveToAird(att, msg) {
    const owner = att?.owner_username || msg?.sender_username || '';
    return owner !== me;
  }

  function attachmentMenuItems(msg) {
    const atts = msgAttachments(msg);
    if (!atts.length) return '';
    return atts.map((att, i) => {
      const fileLabel = atts.length > 1 ? ` ${esc(att.original_name || 'file')}` : '';
      const parts = [];
      if (!isVoiceAtt(att)) {
        parts.push(
          `<button type="button" data-att="open" data-url="${esc(attOpenUrl(att, msg, i))}">Open${fileLabel}</button>`,
        );
      }
      parts.push(
        `<button type="button" data-att="download" data-id="${esc(msg.id)}" data-i="${i}">Download${fileLabel}</button>`,
      );
      if (canSaveToAird(att, msg)) {
        parts.push(
          `<button type="button" data-att="save" data-id="${esc(msg.id)}" data-i="${i}">Save to Aird</button>`,
        );
      }
      return parts.join('');
    }).join('');
  }

  function attFrame(msg, att, index, inner, multi) {
    const name = att.original_name || 'file';
    const pick = multi
      ? `<label class="chat-att-pick"><input type="checkbox" data-att-pick data-i="${index}" aria-label="Select ${esc(name)}"></label>`
      : '';
    const media = isImageAtt(att, msg) || isGifAtt(att, msg) ? ' chat-att-media' : '';
    return `<div class="chat-att-item">${pick}<div class="chat-att-body${media}">${inner}</div></div>`;
  }

  function finiteAudioDuration(audio) {
    const d = Number(audio?.duration);
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  /** MediaRecorder webm/opus often reports Infinity until forced. */
  function resolveVoiceDuration(audio, getIntent) {
    return new Promise((resolve) => {
      const known = () => finiteAudioDuration(audio);
      if (known()) {
        resolve(known());
        return;
      }
      let settled = false;
      const restoreIntent = (dur) => {
        const raw = typeof getIntent === 'function' ? Number(getIntent()) : 0;
        const intent = Number.isFinite(raw) && raw > 0 ? raw : 0;
        const t = dur > 0 ? Math.min(intent, dur) : intent;
        try { audio.currentTime = t; } catch { /* ignore */ }
      };
      const finish = () => {
        if (settled) return;
        const d = known();
        if (!d) return;
        settled = true;
        cleanup();
        restoreIntent(d);
        resolve(d);
      };
      const force = () => {
        try { audio.currentTime = 1e101; } catch { /* ignore */ }
      };
      const cleanup = () => {
        audio.removeEventListener('loadedmetadata', onReady);
        audio.removeEventListener('durationchange', finish);
        audio.removeEventListener('seeked', finish);
      };
      const onReady = () => {
        if (known()) finish();
        else force();
      };
      audio.addEventListener('loadedmetadata', onReady);
      audio.addEventListener('durationchange', finish);
      audio.addEventListener('seeked', finish);
      if (audio.readyState >= 1) onReady();
      else audio.load();
      setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const d = known();
        if (d) restoreIntent(d);
        resolve(d);
      }, 2500);
    });
  }

  function bindVoicePlayers(root) {
    const scope = root || messagesEl;
    if (!scope) return;
    scope.querySelectorAll('.chat-voice[data-voice="1"]').forEach((wrap) => {
      if (wrap.dataset.bound === '1') return;
      wrap.dataset.bound = '1';
      const audio = wrap.querySelector('audio');
      const playBtn = wrap.querySelector('.chat-voice-play');
      const seek = wrap.querySelector('.chat-voice-seek');
      const timeEl = wrap.querySelector('.chat-voice-time');
      if (!audio || !playBtn || !seek || !timeEl) return;
      let scrubbing = false;
      let knownDur = 0;
      let intentTime = 0;
      const syncPlayBtn = () => {
        playBtn.innerHTML = audio.paused ? VOICE_PLAY_SVG : VOICE_PAUSE_SVG;
        playBtn.setAttribute('aria-label', audio.paused ? 'Play voice message' : 'Pause voice message');
      };
      const applySeekMax = (dur) => {
        if (!(dur > 0)) return;
        knownDur = dur;
        seek.max = String(dur);
        seek.disabled = false;
      };
      const syncTimes = () => {
        const dur = knownDur || finiteAudioDuration(audio);
        if (dur > 0 && Number(seek.max) !== dur) applySeekMax(dur);
        const cur = scrubbing ? intentTime : (audio.currentTime || 0);
        // Until duration is known, grow the track so scrubbing still works.
        if (!scrubbing && !(dur > 0)) {
          const floor = Math.max(Number(seek.max) || 0, cur + 0.5, 1);
          seek.max = String(floor);
        }
        if (!scrubbing) {
          seek.value = String(Math.min(cur, Number(seek.max) || cur || 0));
          intentTime = Number(seek.value) || 0;
        }
        const showDur = knownDur || finiteAudioDuration(audio);
        timeEl.textContent = showDur > 0
          ? `${formatVoiceClock(cur)} / ${formatVoiceClock(showDur)}`
          : formatVoiceClock(cur);
      };
      const seekTo = (raw) => {
        const t = Number(raw);
        if (!Number.isFinite(t) || t < 0) return;
        const dur = knownDur || finiteAudioDuration(audio);
        const capped = dur > 0 ? Math.min(t, dur) : t;
        intentTime = capped;
        seek.value = String(capped);
        try { audio.currentTime = capped; } catch { /* ignore */ }
        syncTimes();
      };
      playBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (audio.paused) {
          // Honor scrubber position — duration probing used to reset to 0.
          seekTo(seek.value);
          pauseOtherVoice(audio);
          audio.play().catch(() => {});
        } else {
          audio.pause();
        }
      });
      seek.addEventListener('pointerdown', (ev) => {
        scrubbing = true;
        ev.stopPropagation();
        try { seek.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
      });
      seek.addEventListener('pointerup', (ev) => {
        ev.stopPropagation();
        seekTo(seek.value);
        scrubbing = false;
      });
      seek.addEventListener('pointercancel', () => { scrubbing = false; });
      seek.addEventListener('click', (ev) => ev.stopPropagation());
      seek.addEventListener('input', (ev) => {
        scrubbing = true;
        ev.stopPropagation();
        const t = Number(seek.value) || 0;
        intentTime = t;
        timeEl.textContent = (knownDur || finiteAudioDuration(audio)) > 0
          ? `${formatVoiceClock(t)} / ${formatVoiceClock(knownDur || finiteAudioDuration(audio))}`
          : formatVoiceClock(t);
        try { audio.currentTime = t; } catch { /* ignore */ }
      });
      seek.addEventListener('change', (ev) => {
        ev.stopPropagation();
        seekTo(seek.value);
        scrubbing = false;
      });
      audio.addEventListener('play', () => {
        pauseOtherVoice(audio);
        syncPlayBtn();
      });
      audio.addEventListener('pause', () => {
        if (activeVoiceAudio === audio) activeVoiceAudio = null;
        syncPlayBtn();
      });
      audio.addEventListener('ended', () => {
        intentTime = 0;
        audio.currentTime = 0;
        if (activeVoiceAudio === audio) activeVoiceAudio = null;
        syncPlayBtn();
        syncTimes();
      });
      audio.addEventListener('loadedmetadata', syncTimes);
      audio.addEventListener('durationchange', syncTimes);
      audio.addEventListener('timeupdate', syncTimes);
      seek.disabled = false;
      if (!(Number(seek.max) > 0)) seek.max = '1';
      syncPlayBtn();
      syncTimes();
      resolveVoiceDuration(audio, () => intentTime).then((dur) => {
        if (dur > 0) applySeekMax(dur);
        // Re-apply scrub position after duration probe (it seeks internally).
        if (intentTime > 0) seekTo(intentTime);
        else syncTimes();
      });
    });
  }

  function refPreviewHtml(token, slug) {
    const named = /^(?:#list:|\$\$poll:|\/\/meet:)/i.test(token);
    if (!named && !String(slug).includes('-')) return '';
    let kind = 'list';
    if (/^\$\$/i.test(token)) kind = 'poll';
    else if (token.startsWith('//')) kind = 'meet';
    return `<div class="chat-collab-card chat-collab-preview" data-kind="${kind}" data-slug="${esc(String(slug).toLowerCase())}"><div class="chat-collab-live"><h4>${esc(token)}</h4><div class="chat-collab-meta">Loading…</div></div></div>`;
  }

  function highlightRefs(html) {
    return String(html || '').replace(
      /(^|<br>|\s)((?:\$\$poll:|\$\$|\/\/meet:|\/\/|#list:|#)([a-z0-9]+(?:-[a-z0-9]+)*))/gi,
      (all, pre, token, slug) => {
        const block = refPreviewHtml(token, slug);
        return block ? `${pre}${block}` : all;
      },
    );
  }

  function highlightMentions(html) {
    return String(html || '').replace(/@([A-Za-z0-9_.\-@]+)/g, (all, name) => {
      const members = (activeConv()?.members || []).map((m) => m.username);
      if (members.includes(name)) return `<span class="chat-mention">@${esc(name)}</span>`;
      return all;
    });
  }

  function activeConv() {
    return conversations.find((c) => c.id === activeConvId) || null;
  }

  function attachmentHtml(msg) {
    const atts = msgAttachments(msg);
    if (!atts.length) return '';
    const multi = atts.length > 1;
    const cards = atts.map((att, i) => {
      const name = att.original_name || 'file';
      const previewUrl = fileUrl(msg, i);
      const openUrl = attOpenUrl(att, msg, i);
      const blank = att.share_url ? '' : ' target="_blank" rel="noopener"';
      let inner = '';
      if (isVoiceAtt(att)) {
        inner = voicePlayerHtml(msg, att, i);
      } else if (isImageAtt(att, msg)) {
        const gif = isGifAtt(att, msg) ? ' data-gif="1"' : '';
        inner = `<img src="${esc(previewUrl)}" alt="${esc(name)}" class="chat-msg-image" data-full="${esc(previewUrl)}"${gif} onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'chat-file-unavailable',textContent:'File unavailable'}))">`;
      } else if (isFolderAtt(att)) {
        inner = `<a class="chat-file-card chat-file-card--folder" href="${esc(openUrl)}">${esc(name)}/</a>`;
      } else {
        inner = `<a class="chat-file-card" href="${esc(openUrl)}"${blank}>${esc(name)}</a>`;
      }
      return attFrame(msg, att, i, inner, multi);
    }).join('');
    const saveBulk = atts.some((att) => canSaveToAird(att, msg))
      ? `<button type="button" class="btn btn-xs btn-outline" data-att-bulk="save" data-id="${esc(msg.id)}">Save to Aird</button>`
      : '';
    const bulk = multi
      ? `<div class="chat-att-bulk" hidden><span class="chat-att-bulk-count"></span>${saveBulk}<button type="button" class="btn btn-xs btn-ghost" data-att-bulk="download" data-id="${esc(msg.id)}">Download</button></div>`
      : '';
    return `<div class="chat-att-stack" data-att-stack="${esc(msg.id)}">${cards}${bulk}</div>`;
  }

  function chatPlain(body) {
    return String(body || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(div|p|li)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .replace(/\u00a0/g, ' ');
  }

  function normalizeBreaks(html) {
    return String(html || '')
      .replace(/<div><br\s*\/?><\/div>/gi, '<br>')
      .replace(/<\/div>/gi, '')
      .replace(/<div[^>]*>/gi, '<br>')
      .replace(/<\/p>/gi, '')
      .replace(/<p[^>]*>/gi, '<br>')
      .replace(/^(?:<br\s*\/?>)+/i, '')
      .replace(/(?:<br\s*\/?>)+$/i, '');
  }

  function sanitizeMessageHtml(html) {
    const clean = E2E?.sanitizeHtml ? E2E.sanitizeHtml(normalizeBreaks(html)) : '';
    return /<(strong|em|b|i|a|code|br)\b/i.test(clean) ? clean : '';
  }

  function inlineMarks(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html || '');
    return [...tpl.content.querySelectorAll('strong, b, em, i, a, code')]
      .map((node) => `${node.tagName}:${(node.textContent || '').trim()}`)
      .join('|');
  }

  function messageBodyFromElement(root) {
    if (!root) return '';
    const clone = root.cloneNode(true);
    clone.querySelectorAll('.chat-collab-card, .chat-collab-preview').forEach((card) => {
      card.replaceWith(document.createTextNode(card.querySelector('h4')?.textContent || ''));
    });
    clone.querySelectorAll('.chat-mention').forEach((node) => {
      node.replaceWith(document.createTextNode(node.textContent || ''));
    });
    const plain = chatPlain(clone.innerHTML).replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '').trim();
    if (!plain) return '';
    return sanitizeMessageHtml(clone.innerHTML) || plain;
  }

  function chatBodyHtml(body) {
    const raw = String(body || '');
    const formatted = sanitizeMessageHtml(raw);
    if (formatted && chatPlain(formatted).trim()) {
      return highlightRefs(highlightMentions(formatted));
    }
    const legacy = /<\/?[a-z][^>]*>/i.test(raw) || /&(?:nbsp|amp|lt|gt|quot|apos|#39);/i.test(raw);
    const plain = (legacy ? chatPlain(raw) : raw.replace(/\u00a0/g, ' '))
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\n+|\n+$/g, '');
    if (!plain.trim()) return '';
    return highlightRefs(highlightMentions(esc(plain).replace(/\n/g, '<br>')));
  }

  function klipyHtml(msg) {
    const raw = msg?.metadata?.klipy;
    const url = klipyMediaUrl(raw?.url);
    if (!url) return '';
    const page = klipyPage(raw.page, raw.id);
    const title = String(raw.title || 'GIF');
    const w = Number(raw.width) || 0;
    const h = Number(raw.height) || 0;
    const size = w > 0 && h > 0 ? ` width="${w}" height="${h}"` : '';
    return `<a class="chat-klipy" href="${esc(page)}" target="_blank" rel="noopener noreferrer"><img class="chat-klipy-img" src="${esc(url)}" alt="${esc(title)}"${size} crossorigin="anonymous" decoding="async"></a>`;
  }

  function messageLabel(msg) {
    const plain = chatPlain(msg?.body).replace(/\s+/g, ' ').trim();
    if (plain) return plain.slice(0, 80);
    const att = msgAttachments(msg || {})[0];
    if (att) {
      const name = att.original_name || att.name || '';
      if (isGifAtt(att, msg)) return name || 'GIF';
      if (isVoiceAtt(att)) return 'Voice message';
      if (isImageAtt(att, msg)) return name || 'Photo';
      if (isFolderAtt(att)) return `${name || 'Folder'}/`;
      return name || 'File';
    }
    if (msg?.msg_type === 'gif') return 'GIF';
    if (msg?.msg_type === 'file') return 'File';
    return 'Message';
  }

  function rememberMsgLabel(msg) {
    if (!msg?.id) return;
    replyLabelCache.set(msg.id, messageLabel(msg));
  }

  function rowLabel(row) {
    const id = row?.dataset?.msgId;
    if (id && replyLabelCache.has(id)) return replyLabelCache.get(id);
    const text = (row?.querySelector('.chat-msg-text')?.innerText || '').replace(/\s+/g, ' ').trim();
    return (text || 'Message').slice(0, 80);
  }

  function findMessageRow(id) {
    const want = String(id || '');
    if (!want || !messagesEl) return null;
    return [...messagesEl.querySelectorAll('[data-msg-id]')].find((el) => el.dataset.msgId === want) || null;
  }

  function replyQuoteHtml(msg) {
    const replyId = String(msg.reply_to_id || '').trim();
    if (!replyId || replyId === String(msg.id)) return '';
    const preview = replyLabelCache.get(replyId) || 'Original message';
    return `<button type="button" class="chat-quote" data-jump="${esc(replyId)}">${esc(preview)}</button>`;
  }

  function reactionsHtml(msg) {
    const groups = {};
    (msg.reactions || []).forEach((r) => {
      groups[r.emoji] = groups[r.emoji] || [];
      groups[r.emoji].push(r.username);
    });
    const chips = Object.entries(groups).map(([emoji, users]) => {
      const mineChip = users.includes(me) ? ' is-mine' : '';
      return `<button type="button" class="chat-react-chip${mineChip}" data-emoji="${esc(emoji)}" data-id="${esc(msg.id)}" title="${esc(users.join(', '))}">${emoji} ${users.length}</button>`;
    }).join('');
    return chips ? `<div class="chat-react-row">${chips}</div>` : '';
  }

  function hoverBarHtml(msg) {
    const id = esc(msg.id);
    const emojis = REACTIONS.map((e) =>
      `<button type="button" class="chat-react-emoji" data-emoji="${e}" data-id="${id}" title="${e}">${e}</button>`
    ).join('') + `<button type="button" class="chat-react-emoji" data-react-more="${id}" aria-label="All emoji">＋</button>`;
    const deleteBtn = `<button type="button" class="chat-hover-delete" data-act="delete" data-id="${id}">Delete</button>`;
    const mineActs = msg._mine
      ? `<button type="button" data-act="edit" data-id="${id}">Edit</button>`
      : '';
    const attActs = attachmentMenuItems(msg);
    const attSep = attActs ? '<div class="chat-menu-sep" role="separator"></div>' : '';
    return `<div class="chat-hover-bar" role="toolbar" aria-label="Message actions">
      ${emojis}
      ${deleteBtn}
      <details class="chat-msg-more">
        <summary aria-label="More">⋯</summary>
        <div class="chat-msg-more-list">
          ${attActs}${attSep}
          <button type="button" data-act="reply" data-id="${id}">Reply</button>
          <button type="button" data-act="copy" data-id="${id}">Copy</button>
          <button type="button" data-act="forward" data-id="${id}">Forward</button>
          <button type="button" data-act="select" data-id="${id}">Select</button>
          <button type="button" data-act="pin" data-id="${id}">Pin</button>
          ${mineActs}
          <button type="button" data-act="delete" data-id="${id}">Delete</button>
        </div>
      </details>
    </div>`;
  }

  function cursorMs(value) {
    const n = Date.parse(value || '');
    return Number.isFinite(n) ? n : 0;
  }

  function receiptTouchesMsg(receipt, msg) {
    if (receipt.last_read_id && receipt.last_read_id === msg.id) return true;
    const readAt = cursorMs(receipt.last_read_at);
    const created = cursorMs(msg.created_at);
    return readAt > 0 && created > 0 && readAt >= created;
  }

  function receiptDeliveredMsg(receipt, msg) {
    return receipt.last_delivered_id === msg.id
      || (receipt.last_delivered_at && receipt.last_delivered_at >= msg.created_at);
  }

  function receiptStatusLabel(receipt, msg) {
    if (receiptTouchesMsg(receipt, msg)) {
      if (msg._e2e && receipt.decrypted) return 'Decrypted & seen';
      if (msg._e2e) return 'Seen';
      return 'Seen';
    }
    if (receiptDeliveredMsg(receipt, msg)) {
      return 'Delivered';
    }
    if (msg._e2e && receipt.decrypted) return 'Decrypted';
    return '';
  }

  function mineRows() {
    return [...(messagesEl?.querySelectorAll('.chat-msg-row--mine[data-msg-id]') || [])];
  }

  function msgFromRow(row) {
    return {
      id: row.dataset.msgId,
      created_at: row.dataset.createdAt || '',
      _mine: true,
      _e2e: row.dataset.e2e === '1',
    };
  }

  function directReceiptText(msg) {
    let best = '';
    const rank = { Decrypted: 1, Delivered: 2, Seen: 3, 'Decrypted & seen': 4 };
    receipts.forEach((receipt) => {
      const label = receiptStatusLabel(receipt, msg);
      if ((rank[label] || 0) > (rank[best] || 0)) best = label;
    });
    return best;
  }

  function groupReceiptText(msg) {
    const parts = [];
    let seen = false;
    let delivered = false;
    receipts.forEach((receipt) => {
      const label = receiptStatusLabel(receipt, msg);
      if (!label) return;
      if (label === 'Seen' || label === 'Decrypted & seen') seen = true;
      if (label === 'Delivered') delivered = true;
      const note = label === 'Decrypted & seen' || label === 'Decrypted'
        ? ' (decrypted)'
        : label === 'Delivered' ? ' (delivered)' : '';
      parts.push(`${receipt.username}${note}`);
    });
    if (!parts.length) return '';
    const prefix = seen ? 'Seen by' : delivered ? 'Delivered to' : 'Decrypted for';
    return `${prefix} ${parts.join(', ')}`;
  }

  function dropReceipts(keep) {
    messagesEl?.querySelectorAll('.chat-seen').forEach((node) => {
      if (node !== keep) node.remove();
    });
  }

  /** One receipt, under the latest message you sent. Repeat updates reuse that node. */
  function placeReceipt() {
    if (!messagesEl || enhancedSecureView) return;
    const target = mineRows().at(-1);
    const text = target && receipts.length
      ? (activeConv()?.kind === 'group' ? groupReceiptText(msgFromRow(target)) : directReceiptText(msgFromRow(target)))
      : '';
    if (!target || !text) {
      dropReceipts(null);
      return;
    }
    const foot = target.closest('.chat-msg-run')?.querySelector(':scope > .chat-run-foot');
    const host = foot && target.classList.contains('is-tail')
      ? foot
      : (target.querySelector('.chat-msg-stack') || target);
    let node = host.querySelector(':scope > .chat-seen');
    if (!node) {
      node = document.createElement('div');
      node.className = 'chat-seen';
      host.appendChild(node);
    }
    if (node.textContent !== text) node.textContent = text;
    dropReceipts(node);
  }

  function cardHtml(msg) {
    const card = msg?.metadata?.card;
    if (!card || msg.msg_type !== 'card') return '';
    const kind = String(card.kind || '').toLowerCase();
    const title = esc(card.title || kind);
    const snap = card.snapshot || {};
    let meta = '';
    if (kind === 'poll') meta = `${snap.total_votes || 0} votes`;
    if (kind === 'list') meta = `${snap.done || 0}/${snap.total || 0} done`;
    if (kind === 'meet') meta = snap.live ? 'Live' : 'Ended';
    const href = kind === 'poll' ? `/polls#${card.id}` : kind === 'list' ? `/lists?id=${encodeURIComponent(card.id)}` : (snap.slug ? `/meet/${snap.slug}` : '/meet');
    const openLabel = kind === 'list' ? 'View in lists' : 'Open full page';
    return `<div class="chat-collab-card" data-kind="${esc(kind)}" data-id="${esc(card.id)}">
      <div class="chat-collab-live"><h4>${title}</h4><div class="chat-collab-meta">${esc(meta)}</div></div>
      <a class="btn btn-ghost btn-xs" href="${esc(href)}">${openLabel}</a>
    </div>`;
  }

  function missedBannerHtml(msg) {
    const id = esc(msg.id);
    const label = esc(msg.body || 'Missed call');
    return `<div class="chat-missed" data-msg-id="${id}" data-mine="1" data-created-at="${esc(msg.created_at || '')}"><span>${label}</span><button type="button" class="chat-missed-x" data-act="delete" data-id="${id}" aria-label="Delete missed call">×</button></div>`;
  }

  function messageHtml(msg) {
    if (msg.msg_type === 'missed') return missedBannerHtml(msg);
    rememberMsgLabel(msg);
    const rowClass = msg._mine ? 'chat-msg-row--mine' : 'chat-msg-row--theirs';
    const bubbleClass = msg._mine ? 'aird-chat-bubble--mine' : 'aird-chat-bubble--theirs';
    let body = '';
    if (msg.forwarded_from || msg.metadata?.forwarded_from) {
      body += '<div class="chat-forwarded">Forwarded</div>';
    }
    body += replyQuoteHtml(msg);
    const catalog = klipyHtml(msg);
    const hasAtt = msgAttachments(msg).length > 0 || ((msg.msg_type === 'file' || msg.msg_type === 'gif') && !catalog);
    if (msg.msg_type === 'card') {
      body += cardHtml(msg);
    }
    const rendered = chatBodyHtml(msg.body);
    if (rendered) {
      body += `<div class="chat-msg-text">${rendered}</div>`;
    }
    if (catalog) body += catalog;
    if (hasAtt) {
      body += attachmentHtml(msg);
    }
    if (msg.edited_at) body += '<span class="chat-edited">edited</span>';
    const nameLine = msg._mine
      ? ''
      : `<div class="chat-msg-name">${esc(msg.sender_display_name || userLabel(msg.sender_username, activeConv()) || msg.sender_username)}</div>`;
    const selected = selectedIds.has(msg.id) ? ' is-selected' : '';
    const checked = selectedIds.has(msg.id) ? ' checked' : '';
    const minKey = minuteKey(msg.created_at);
    return `<div class="chat-msg-row ${rowClass}${selected}" data-msg-id="${esc(msg.id)}" data-sender="${esc(msg.sender_username || '')}" data-ts="${messageStamp(msg.created_at)}" data-minute="${esc(minKey)}" data-mine="${msg._mine ? '1' : '0'}" data-e2e="${msg._e2e ? '1' : '0'}" data-decrypt-ok="${msg._decryptOk ? '1' : '0'}" data-created-at="${esc(msg.created_at || '')}"><label class="chat-msg-select"><input type="checkbox" data-select-id="${esc(msg.id)}"${checked} aria-label="Select message"></label>${avatarHtml(msg.sender_username, '', msg.sender_username)}<div class="chat-msg-stack">${nameLine}<div class="chat-msg-main">${hoverBarHtml(msg)}<div class="aird-chat-bubble ${bubbleClass}"><div class="aird-chat-bubble-body">${body}</div>${reactionsHtml(msg)}</div></div><div class="chat-msg-time">${esc(formatTime(msg.created_at))}</div></div></div>`;
  }

  function refreshSeenIndicators() {
    placeReceipt();
  }

  function mergeReadReceipt(prev, data) {
    const next = {
      ...prev,
      username: data.username,
      decrypted: data.decrypted === true || prev.decrypted === true,
    };
    const prevMs = cursorMs(prev.last_read_at);
    const incomingMs = cursorMs(data.last_read_at);
    if (!prev.last_read_id || incomingMs >= prevMs) {
      if (data.last_read_id) next.last_read_id = data.last_read_id;
      if (data.last_read_at) next.last_read_at = data.last_read_at;
    }
    return next;
  }

  function handleSaveCopyClick(e) {
    const btn = e.currentTarget;
    btn.closest('details')?.removeAttribute('open');
    saveCopy(btn.dataset.id, btn.dataset.i).catch((err) => alert(err.message));
  }

  function syncAttBulk(stack) {
    if (!stack) return;
    const n = stack.querySelectorAll('[data-att-pick]:checked').length;
    const bar = stack.querySelector('.chat-att-bulk');
    if (!bar) return;
    bar.hidden = n === 0;
    const count = bar.querySelector('.chat-att-bulk-count');
    if (count) count.textContent = n === 1 ? '1 selected' : `${n} selected`;
  }

  function pickedIndexes(stack) {
    return [...stack.querySelectorAll('[data-att-pick]:checked')].map((box) => box.dataset.i);
  }

  function triggerFileDownload(messageId, indexes) {
    if (!activeConvId || !messageId || !indexes.length) return;
    const params = new URLSearchParams();
    indexes.forEach((index) => params.append('i', String(index)));
    params.set('dl', '1');
    const link = document.createElement('a');
    link.href = `/api/chat/conversations/${activeConvId}/messages/${messageId}/file?${params}`;
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
  }

  async function saveCopies(messageId, indexes) {
    if (!activeConvId || !indexes.length) return;
    const picker = globalThis.AirdFolderPicker;
    if (!picker?.open) throw new Error('Folder picker unavailable');
    picker.init?.();
    const dest = await picker.open('copy', { title: 'Save to a folder in your Aird', confirmLabel: 'Save here' });
    if (dest === null || dest === undefined) return;
    let saved = 0;
    let owned = 0;
    const errors = [];
    for (const index of indexes) {
      try {
        const data = await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}/save-copy?i=${encodeURIComponent(index)}`, {
          method: 'POST',
          body: JSON.stringify({ dest_dir: dest }),
        });
        if (data.already_owner) owned += 1;
        else saved += 1;
      } catch (err) {
        errors.push(err.message || 'Could not save');
      }
    }
    const bits = [];
    if (saved) bits.push(`Saved ${saved} to your Aird.`);
    if (owned) bits.push(`${owned} already in your Aird.`);
    if (errors.length) bits.push(errors[0]);
    if (bits.length) alert(bits.join(' '));
  }

  function ensureReactDelegation() {
    if (!messagesEl || messagesEl.dataset.reactBound === '1') return;
    messagesEl.dataset.reactBound = '1';
    messagesEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.chat-react-chip, .chat-react-emoji');
      if (!btn || !messagesEl.contains(btn)) return;
      e.preventDefault();
      e.stopPropagation();
      if (btn.dataset.reactMore) {
        openEmojiPicker({ type: 'react', id: btn.dataset.reactMore }, btn);
        return;
      }
      const messageId = btn.dataset.id;
      const emoji = btn.dataset.emoji;
      if (!messageId || !emoji) return;
      react(messageId, emoji).catch((err) => alert(err.message));
    });
  }

  function bindMessageUi(root) {
    const scope = root || messagesEl;
    if (!scope) return;
    ensureReactDelegation();
    scope.querySelectorAll('.chat-msg-image').forEach((img) => {
      if (img.dataset.boundUi === '1') return;
      img.dataset.boundUi = '1';
      img.addEventListener('click', () => openLightbox(img));
    });
    scope.querySelectorAll('.chat-msg-image[data-gif="1"], .chat-klipy-img').forEach((img) => {
      armGif(img, { controls: true });
    });
    bindVoicePlayers(scope);
    scope.querySelectorAll('[data-att="open"]').forEach((btn) => {
      if (btn.dataset.boundUi === '1') return;
      btn.dataset.boundUi = '1';
      btn.addEventListener('click', () => {
        btn.closest('details')?.removeAttribute('open');
        window.open(btn.dataset.url, '_blank', 'noopener');
      });
    });
    scope.querySelectorAll('[data-att="save"]').forEach((btn) => {
      if (btn.dataset.boundUi === '1') return;
      btn.dataset.boundUi = '1';
      btn.addEventListener('click', handleSaveCopyClick);
    });
    scope.querySelectorAll('[data-att="download"]').forEach((btn) => {
      if (btn.dataset.boundUi === '1') return;
      btn.dataset.boundUi = '1';
      btn.addEventListener('click', () => {
        btn.closest('details')?.removeAttribute('open');
        triggerFileDownload(btn.dataset.id, [btn.dataset.i || '0']);
      });
    });
    scope.querySelectorAll('[data-att-bulk]').forEach((btn) => {
      if (btn.dataset.boundUi === '1') return;
      btn.dataset.boundUi = '1';
      btn.addEventListener('click', () => {
        const stack = btn.closest('[data-att-stack]');
        const indexes = stack ? pickedIndexes(stack) : [];
        if (!indexes.length) return;
        if (btn.dataset.attBulk === 'download') {
          triggerFileDownload(btn.dataset.id, indexes);
          return;
        }
        saveCopies(btn.dataset.id, indexes).catch((err) => alert(err.message));
      });
    });
    scope.querySelectorAll('[data-att-pick]').forEach((box) => {
      if (box.dataset.boundUi === '1') return;
      box.dataset.boundUi = '1';
      box.addEventListener('change', () => syncAttBulk(box.closest('[data-att-stack]')));
    });
    scope.querySelectorAll('.chat-hover-bar [data-act]').forEach((btn) => {
      if (btn.dataset.boundUi === '1') return;
      btn.dataset.boundUi = '1';
      btn.addEventListener('click', () => onMsgAction(btn.dataset.act, actionMessageId(btn)));
    });
    scope.querySelectorAll('[data-ref-token]').forEach((btn) => {
      if (btn.dataset.boundUi === '1') return;
      btn.dataset.boundUi = '1';
      btn.addEventListener('click', () => {
        openMentionToken(btn.dataset.refToken, me).catch((err) => alert(err.message));
      });
    });
    scope.querySelectorAll('.chat-collab-card').forEach((node) => {
      if (node.dataset.bound === '1') return;
      node.dataset.bound = '1';
      import('../collab-ui.js').then((mod) => mod.hydrateCard(node, { me })).catch(() => {});
    });
  }

  function scrollParentFor(el) {
    let node = el.parentElement;
    while (node) {
      const oy = getComputedStyle(node).overflowY;
      if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && node.scrollHeight > node.clientHeight + 1) {
        return node;
      }
      node = node.parentElement;
    }
    return messagesEl;
  }

  function openLightbox(imgEl) {
    const dlg = qs('#chatLightbox');
    const img = qs('#chatLightboxImg');
    const url = (imgEl?.dataset.full || imgEl?.src) || '';
    if (img && url) img.src = url;
    dlg?.showModal();
  }

  async function jumpTo(id) {
    let el = findMessageRow(id);
    let tries = 0;
    while (!el && hasOlder && tries < 40) {
      tries += 1;
      await loadOlderMessages();
      el = findMessageRow(id);
    }
    if (!el) return;
    const scroller = scrollParentFor(el) || messagesEl;
    if (!scroller) return;
    const er = el.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    scroller.scrollTop += er.top - sr.top - (sr.height - er.height) / 2;
    el.classList.add('chat-msg-flash', 'chat-msg-flash--bg');
    setTimeout(() => el.classList.remove('chat-msg-flash', 'chat-msg-flash--bg'), 1500);
  }

  async function saveCopy(messageId, index) {
    if (!activeConvId) return;
    const picker = globalThis.AirdFolderPicker;
    if (!picker?.open) throw new Error('Folder picker unavailable');
    picker.init?.();
    const dest = await picker.open('copy', { title: 'Save to a folder in your Aird', confirmLabel: 'Save here' });
    if (dest === null || dest === undefined) return;
    const q = index != null && index !== '' ? `?i=${encodeURIComponent(index)}` : '';
    const data = await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}/save-copy${q}`, {
      method: 'POST',
      body: JSON.stringify({ dest_dir: dest }),
    });
    alert(data.already_owner ? 'You already own this file.' : `Saved to ${data.saved_rel}`);
  }

  async function react(messageId, emoji) {
    if (enhancedSecureView) {
      await window.AirdEnhancedSecure?.react?.(messageId, emoji);
      return;
    }
    if (!activeConvId) return;
    const data = await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}/reactions`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
    });
    applyReactions(messageId, data.reactions || []);
  }

  function applyReactions(messageId, reactions) {
    const row = messagesEl?.querySelector(`[data-msg-id="${cssEscape(messageId)}"]`);
    if (!row) return;
    const next = reactionsHtml({ id: messageId, reactions });
    const old = row.querySelector('.chat-react-row');
    if (old) {
      if (next) old.outerHTML = next;
      else old.remove();
      return;
    }
    if (!next) return;
    const body = row.querySelector('.aird-chat-bubble-body');
    if (body) body.insertAdjacentHTML('afterend', next);
    else row.querySelector('.aird-chat-bubble')?.insertAdjacentHTML('beforeend', next);
  }

  function actionMessageId(node) {
    const stamped = node?.dataset?.id || '';
    if (stamped && findMessageRow(stamped)) return stamped;
    const segment = node?.closest?.('.chat-msg-text--merged[data-merged-id]');
    if (segment?.dataset?.mergedId) return segment.dataset.mergedId;
    const row = node?.closest?.('[data-msg-id]');
    return row?.dataset?.msgId || stamped;
  }

  function onMsgAction(act, id) {
    closeMessageMenus();
    if (enhancedSecureView) {
      window.AirdEnhancedSecure?.onAction?.(act, id);
      return;
    }
    if (act === 'reply') setReply(id);
    else if (act === 'copy') copyMessage(id);
    else if (act === 'delete') deleteMessage(id).catch((e) => alert(e.message));
    else if (act === 'edit') editMessage(id).catch((e) => alert(e.message));
    else if (act === 'pin') pinMessage(id).catch((e) => alert(e.message));
    else if (act === 'forward') openForward([id]);
    else if (act === 'select') enterSelectMode(id);
  }

  function updateSelectBar() {
    const n = selectedIds.size;
    if (selectCountEl) selectCountEl.textContent = `${n} selected`;
    if (selectForwardBtn) selectForwardBtn.disabled = n === 0;
    const mineCount = [...selectedIds].filter((id) => {
      const row = findMessageRow(id);
      return row?.dataset.mine === '1';
    }).length;
    if (selectDeleteBtn) {
      selectDeleteBtn.disabled = mineCount === 0;
      selectDeleteBtn.textContent = mineCount ? `Delete (${mineCount})` : 'Delete';
    }
  }

  function setSelectMode(on) {
    selectMode = !!on;
    messagesEl?.classList.toggle('chat-selecting', selectMode);
    if (selectBar) selectBar.hidden = !selectMode;
    if (!selectMode) {
      selectedIds.clear();
      messagesEl?.querySelectorAll('.chat-msg-row.is-selected').forEach((el) => {
        el.classList.remove('is-selected');
        const box = el.querySelector('[data-select-id]');
        if (box) box.checked = false;
      });
    }
    updateSelectBar();
  }

  function enterSelectMode(messageId) {
    setSelectMode(true);
    if (messageId) toggleSelected(messageId, true);
  }

  function toggleSelected(messageId, force) {
    if (!messageId) return;
    const on = force == null ? !selectedIds.has(messageId) : !!force;
    if (on) selectedIds.add(messageId);
    else selectedIds.delete(messageId);
    const row = findMessageRow(messageId);
    row?.classList.toggle('is-selected', on);
    const box = row?.querySelector('[data-select-id]');
    if (box) box.checked = on;
    if (selectMode && selectedIds.size === 0) setSelectMode(false);
    else updateSelectBar();
  }

  function closeMessageMenus() {
    messagesEl?.querySelectorAll('.chat-msg-row.is-menu').forEach((el) => {
      el.classList.remove('is-menu');
      const open = el.querySelector('.chat-msg-more[open]');
      if (open) open.open = false;
    });
  }

  function placeHoverBar(row) {
    const bar = row?.querySelector('.chat-hover-bar');
    const pane = messagesEl;
    if (!bar || !pane) return;
    bar.classList.remove('is-drop');
    bar.style.transform = '';
    const paneBox = pane.getBoundingClientRect();
    const barBox = bar.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    if (barBox.right > paneBox.right - 8) dx -= barBox.right - (paneBox.right - 8);
    if (barBox.left + dx < paneBox.left + 8) dx += (paneBox.left + 8) - (barBox.left + dx);
    if (barBox.top < paneBox.top + 4) dy += (paneBox.top + 4) - barBox.top;
    const nextBottom = barBox.bottom + dy;
    if (nextBottom > paneBox.bottom - 4) dy -= nextBottom - (paneBox.bottom - 4);
    bar.style.transform = dx || dy ? `translate(${dx}px, ${dy}px)` : '';
    const menu = bar.querySelector('.chat-msg-more-list');
    if (!menu || !bar.querySelector('.chat-msg-more')?.open) return;
    const menuBox = menu.getBoundingClientRect();
    if (menuBox.top < paneBox.top + 4) bar.classList.add('is-drop');
  }

  function copyMessage(id) {
    const row = findMessageRow(id);
    const segment = messagesEl?.querySelector(`.chat-msg-text--merged[data-merged-id="${cssEscape(id)}"]`);
    const text = (segment?.innerText
      || row?.querySelector('.chat-msg-text')?.innerText
      || row?.querySelector('.aird-chat-bubble-body')?.innerText
      || '').trim();
    if (!text || !navigator.clipboard?.writeText) return;
    navigator.clipboard.writeText(text).catch(() => {});
  }

  function setReply(id, label) {
    replyToId = id;
    const row = findMessageRow(id);
    const text = String(label || rowLabel(row) || 'Message').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (replyPreview) replyPreview.textContent = `Replying to: ${text}`;
    replyBar?.classList.remove('hidden');
    editor?.focus();
  }

  function clearReply() {
    replyToId = null;
    replyBar?.classList.add('hidden');
  }

  async function editMessage(messageId) {
    const row = messagesEl?.querySelector(`[data-msg-id="${cssEscape(messageId)}"]`);
    const textEl = messagesEl?.querySelector(`.chat-msg-text--merged[data-merged-id="${cssEscape(messageId)}"]`)
      || row?.querySelector('.chat-msg-text');
    if (!row || !textEl || textEl.isContentEditable) return;
    row.querySelectorAll('details[open]').forEach((d) => { d.open = false; });
    const originalHtml = textEl.innerHTML;
    const originalText = (textEl.innerText || '').trim();
    textEl.contentEditable = 'true';
    textEl.classList.add('chat-msg-text--editing');
    textEl.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(textEl);
    sel?.removeAllRanges();
    sel?.addRange(range);
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      textEl.contentEditable = 'false';
      textEl.classList.remove('chat-msg-text--editing');
      textEl.removeEventListener('keydown', onKey);
      textEl.removeEventListener('blur', onBlur);
      const nextHtml = messageBodyFromElement(textEl);
      const next = chatPlain(nextHtml || textEl.innerText || '').trim();
      const sameMarks = inlineMarks(nextHtml) === inlineMarks(originalHtml);
      if (!save || !next || (next === originalText && sameMarks)) {
        textEl.innerHTML = originalHtml;
        return;
      }
      try {
        if (!E2E?.ready()) throw new Error('Waiting for the chat key…');
        const ok = await e2eReady(activeConvId);
        if (!ok) throw new Error('Waiting for the chat key…');
        const stored = nextHtml || next;
        const e2e = await E2E.encrypt(activeConvId, stored);
        const data = await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            e2e,
            mentions: extractMentions(stored, activeConv()),
          }),
        });
        if (data.message) {
          replaceMessage(await prepareMessage(data.message)).catch((err) => {
            console.debug('replaceMessage after edit failed', err);
          });
        }
      } catch (err) {
        textEl.innerHTML = originalHtml;
        setE2eStatus(err.message);
      }
    };
    const onKey = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        textEl.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        runAsync(() => finish(false), 'editMessage finish cancel');
      }
    };
    const onBlur = () => runAsync(() => finish(true), 'editMessage finish save');
    textEl.addEventListener('keydown', onKey);
    textEl.addEventListener('blur', onBlur);
  }

  async function pinMessage(messageId) {
    const data = await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}/pin`, { method: 'POST' });
    pins = data.pins || [];
    renderPins();
  }

  async function unpinMessage(messageId) {
    const data = await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}/pin`, { method: 'DELETE' });
    pins = data.pins || [];
    renderPins();
  }

  function renderPins() {
    if (!pinBar) return;
    if (!pins.length) {
      pinBar.hidden = true;
      pinBar.innerHTML = '';
      return;
    }
    pinBar.hidden = false;
    pinBar.innerHTML = pins.map((p) =>
      `<button type="button" class="chat-pin-item" data-id="${esc(p.message_id)}">${esc(p.preview || 'Pinned')}</button><button type="button" class="chat-pin-x" data-unpin="${esc(p.message_id)}" aria-label="Unpin">×</button>`
    ).join('');
    pinBar.querySelectorAll('.chat-pin-item').forEach((btn) => btn.addEventListener('click', () => jumpTo(btn.dataset.id)));
    pinBar.querySelectorAll('[data-unpin]').forEach((btn) => {
      btn.addEventListener('click', handleUnpinClick);
    });
  }

  function handleUnpinClick(e) {
    const id = e.currentTarget.dataset.unpin;
    unpinMessage(id).catch((err) => alert(err.message));
  }

  function openForward(messageIds) {
    const ids = (Array.isArray(messageIds) ? messageIds : [messageIds]).filter(Boolean);
    if (!ids.length) return;
    forwardMsgIds = ids;
    const title = qs('#chatForwardTitle');
    if (title) title.textContent = ids.length > 1 ? `Forward ${ids.length} messages` : 'Forward message';
    const list = qs('#chatForwardList');
    if (list) {
      list.innerHTML = conversations.filter((c) => c.id !== activeConvId).map((c) =>
        `<label class="flex items-center gap-2 py-2 px-1"><input type="checkbox" value="${esc(c.id)}"> ${esc(convTitle(c))}</label>`
      ).join('') || '<p class="text-sm opacity-60">No other conversations</p>';
    }
    qs('#chatForwardModal')?.showModal();
  }

  function throwForwardFailures(out) {
    const failed = (out?.results || []).filter((r) => !r.ok);
    if (!failed.length) return;
    const names = failed.map((r) => {
      const conv = conversations.find((c) => c.id === r.conversation_id);
      return `${conv ? convTitle(conv) : r.conversation_id}: ${r.error || 'failed'}`;
    });
    throw new Error(`Not forwarded to ${names.join('; ')}`);
  }

  async function forwardOneMessage(messageId, targetIds) {
    const isE2e = e2ePlain.has(messageId);
    const plain = e2ePlain.get(messageId)
      || messagesEl?.querySelector(`[data-msg-id="${cssEscape(messageId)}"] .chat-msg-text`)?.innerHTML
      || '';
    if (isE2e) {
      if (!E2E?.ready()) throw new Error('Waiting for the chat key…');
      if (plain.includes('chat-e2e-fail')) throw new Error('Cannot forward a message that did not decrypt on this device');
      const html = E2E.sanitizeHtml(plain);
      const sealed = {};
      for (const id of targetIds) {
        const ok = await e2eReady(id);
        if (!ok) throw new Error('Waiting for the chat key…');
        sealed[id] = await E2E.encrypt(id, html);
      }
      const out = await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}/forward`, {
        method: 'POST',
        body: JSON.stringify({ conversation_ids: targetIds, e2e: sealed }),
      });
      throwForwardFailures(out);
      return;
    }
    const out = await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}/forward`, {
      method: 'POST',
      body: JSON.stringify({ conversation_ids: targetIds }),
    });
    throwForwardFailures(out);
  }

  async function sendForward() {
    if (!activeConvId || !forwardMsgIds.length) return;
    const ids = [...(qs('#chatForwardList')?.querySelectorAll('input:checked') || [])].map((i) => i.value);
    if (!ids.length) return;
    for (const messageId of forwardMsgIds) {
      await forwardOneMessage(messageId, ids);
    }
    qs('#chatForwardModal')?.close();
    forwardMsgIds = [];
    setSelectMode(false);
    await loadConversations();
  }

  function pendingRowText(row) {
    return (
      row.querySelector('.chat-msg-text')?.innerText
      || row.querySelector('.aird-chat-bubble-body')?.innerText
      || ''
    ).replace(/\s+/g, ' ').trim();
  }

  function settlePending(msg) {
    if (!messagesEl || !msg?._mine) return false;
    const incoming = chatPlain(msg.body).replace(/\s+/g, ' ').trim();
    if (!incoming) return false;
    const el = [...messagesEl.querySelectorAll('.chat-msg-row.is-pending')].find((row) => (
      pendingRowText(row) === incoming
    ));
    if (!el) return false;
    const oldId = el.dataset.msgId || '';
    el.dataset.msgId = msg.id;
    el.querySelectorAll('[data-id], [data-select-id], [data-react-more]').forEach((node) => {
      if (node.dataset.id === oldId) node.dataset.id = msg.id;
      if (node.dataset.selectId === oldId) node.dataset.selectId = msg.id;
      if (node.dataset.reactMore === oldId) node.dataset.reactMore = msg.id;
    });
    el.classList.remove('is-pending');
    el.dataset.e2e = msg._e2e ? '1' : '0';
    el.dataset.decryptOk = msg._decryptOk ? '1' : '0';
    el.dataset.createdAt = msg.created_at || el.dataset.createdAt || '';
    if (msg.created_at) {
      el.dataset.ts = String(messageStamp(msg.created_at));
      el.dataset.minute = minuteKey(msg.created_at);
    }
    const time = el.querySelector('.chat-msg-time');
    if (time && msg.created_at) time.textContent = formatTime(msg.created_at);
    return true;
  }

  function showOutgoing(body, reply) {
    const msg = tagMine({
      id: `pending-${Date.now()}`,
      conversation_id: activeConvId,
      sender_username: me,
      msg_type: 'text',
      body,
      created_at: new Date().toISOString(),
      reply_to_id: reply || '',
    });
    stickToEnd = true;
    messagesEl?.querySelector('.chat-empty')?.remove();
    const day = dayKey(msg.created_at);
    if (day && day !== lastDayKey()) {
      messagesEl.insertAdjacentHTML('beforeend', dateChipHtml(msg.created_at));
    }
    messagesEl.insertAdjacentHTML('beforeend', messageHtml(msg));
    const row = messagesEl.lastElementChild;
    row?.classList.add('is-pending');
    bindMessageUi(row);
    reclusterMessages(msg.id);
    scrollToEnd(true);
    return msg.id;
  }

  function dropOutgoing(id) {
    if (!id || !messagesEl) return;
    messagesEl.querySelector(`[data-msg-id="${cssEscape(id)}"]`)?.remove();
    reclusterMessages();
  }

  async function appendMessage(msg) {
    if (!messagesEl) return;
    await prepareMessage(msg);
    tagMine(msg);
    if (msg.conversation_id) cacheUpsert(msg.conversation_id, msg);
    else if (activeConvId) cacheUpsert(activeConvId, msg);
    if (settlePending(msg)) {
      reclusterMessages(msg.id);
      scrollToEnd(Boolean(msg._mine) || stickToEnd);
      return;
    }
    messagesEl.querySelector('.chat-empty')?.remove();
    const day = dayKey(msg.created_at);
    if (day && day !== lastDayKey()) {
      messagesEl.insertAdjacentHTML('beforeend', dateChipHtml(msg.created_at));
    }
    messagesEl.insertAdjacentHTML('beforeend', messageHtml(msg));
    bindMessageUi(messagesEl.lastElementChild);
    reclusterMessages(msg.id);
    scrollToEnd(Boolean(msg._mine) || stickToEnd);
  }

  async function replaceMessage(msg) {
    const el = messagesEl?.querySelector(`[data-msg-id="${cssEscape(msg.id)}"]`);
    const hadVisibleText = !!(el && rowBubbleContent(el));
    seedMessageBody(msg);
    await prepareMessage(msg);
    // A wake/edit frame must not paint an empty E2E shell over a good bubble.
    if (messageIsE2e(msg) && !messageHasBody(msg) && hadVisibleText) {
      if (msg.conversation_id) cacheUpsert(msg.conversation_id, msg);
      else if (activeConvId) cacheUpsert(activeConvId, msg);
      return;
    }
    tagMine(msg);
    if (msg.conversation_id) cacheUpsert(msg.conversation_id, msg);
    else if (activeConvId) cacheUpsert(activeConvId, msg);
    if (!el) {
      runAsync(() => appendMessage(msg), 'appendMessage');
      return;
    }
    el.outerHTML = messageHtml(msg);
    const next = messagesEl.querySelector(`[data-msg-id="${cssEscape(msg.id)}"]`);
    bindMessageUi(next);
    reclusterMessages();
  }

  function removeMessageEl(messageId, convId) {
    const id = String(messageId || '');
    if (!id) return;
    cacheRemove(convId || activeConvId, id);
    const el = messagesEl?.querySelector(`[data-msg-id="${cssEscape(id)}"]`);
    el?.remove();
    reclusterMessages();
    if (pins.some((p) => String(p.message_id) === id)) {
      pins = pins.filter((p) => String(p.message_id) !== id);
      renderPins();
    }
    if (messagesEl && !messagesEl.querySelector('[data-msg-id]')) showEmptyThread();
  }

  function paintMessage(msg) {
    tagMine(msg);
    const day = dayKey(msg.created_at);
    if (day && day !== lastDayKey()) {
      messagesEl.insertAdjacentHTML('beforeend', dateChipHtml(msg.created_at));
    }
    messagesEl.insertAdjacentHTML('beforeend', messageHtml(msg));
    bindMessageUi(messagesEl.lastElementChild);
    reclusterMessages();
  }

  function threadFits() {
    return !!messagesEl && messagesEl.scrollHeight <= messagesEl.clientHeight + 1;
  }

  async function loadOlderMessages() {
    if (!activeConvId || !messagesEl || loadingOlder || !hasOlder) return;
    loadingOlder = true;
    try {
      let guard = 0;
      while (guard < 30 && hasOlder && messagesEl.scrollTop < 64 && (!stickToEnd || threadFits())) {
        const beforeId = firstMessageId();
        if (!beforeId) break;
        guard += 1;
        const prevH = messagesEl.scrollHeight;
        const prevTop = messagesEl.scrollTop;
        const data = await api(`/api/chat/conversations/${activeConvId}/messages?before_id=${encodeURIComponent(beforeId)}&limit=50`);
        const msgs = data.messages || [];
        hasOlder = msgs.length >= 50;
        if (!msgs.length) break;
        for await (const m of msgs) await prepareMessage(m);
        cacheMergeOlder(activeConvId, msgs);
        const cur = cacheGet(activeConvId);
        if (cur) cachePut(activeConvId, { ...cur, hasOlder });
        const firstDay = messagesEl.querySelector('.chat-day');
        const frag = document.createElement('div');
        let prevDay = '';
        msgs.forEach((m) => {
          tagMine(m);
          const day = dayKey(m.created_at);
          if (day && day !== prevDay) {
            frag.insertAdjacentHTML('beforeend', dateChipHtml(m.created_at));
            prevDay = day;
          }
          frag.insertAdjacentHTML('beforeend', messageHtml(m));
        });
        if (firstDay?.dataset.day === prevDay) firstDay.remove();
        const nodes = [...frag.childNodes];
        const first = messagesEl.firstChild;
        if (first) first.before(...nodes);
        else nodes.forEach((n) => messagesEl.append(n));
        nodes.forEach((n) => {
          if (n.nodeType === 1 && n.matches?.('[data-msg-id]')) bindMessageUi(n);
        });
        reclusterMessages();
        messagesEl.scrollTop = messagesEl.scrollHeight - prevH + prevTop;
      }
    } catch (err) {
      console.debug('load older failed', err);
    } finally {
      loadingOlder = false;
    }
  }

  async function refreshOpenThread(convId, gen, { fromCache = false } = {}) {
    const cached = cacheGet(convId);
    const afterId = cached?.messages?.length
      ? cached.messages[cached.messages.length - 1].id
      : '';
    // Warm switch-back: only ask for messages newer than the cache. The extra
    // "latest 50" + gap-index round trips made large chats feel multi-second.
    const [tailData, recentData] = await Promise.all([
      afterId
        ? api(`/api/chat/conversations/${convId}/messages?after_id=${encodeURIComponent(afterId)}&limit=100`)
        : api(`/api/chat/conversations/${convId}/messages?limit=50`),
      afterId && !fromCache
        ? api(`/api/chat/conversations/${convId}/messages?limit=50`)
        : Promise.resolve(null),
    ]);
    if (gen !== loadGen || activeConvId !== convId) return;

    const data = tailData;
    pins = data.pins || recentData?.pins || cached?.pins || [];
    receipts = data.receipts || recentData?.receipts || cached?.receipts || [];
    renderPins();

    let merged = cached?.messages ? cached.messages.map(cloneCachedMessage) : [];
    const newer = data.messages || [];
    const recent = recentData?.messages || [];
    for (const m of newer) await prepareMessage(m);
    for (const m of recent) await prepareMessage(m);
    if (!afterId) {
      merged = newer.map(cloneCachedMessage);
      hasOlder = newer.length >= 50;
    } else {
      const byId = new Map(merged.map((m) => [m.id, m]));
      for (const m of recent) {
        const row = cloneCachedMessage(m);
        byId.set(m.id, mergeCachedMessage(byId.get(m.id), row));
      }
      for (const m of newer) {
        const row = cloneCachedMessage(m);
        byId.set(m.id, mergeCachedMessage(byId.get(m.id), row));
      }
      merged = sortMessages([...byId.values()]);
      // A full recent page means there may still be history above the cache.
      hasOlder = recent.length >= 50 || (cached?.hasOlder ?? true);
    }

    const warmHit = fromCache && newer.length === 0;
    try {
      if (!warmHit) {
        merged = await repairThreadGaps(convId, merged);
        for (const m of merged) await prepareMessage(m);
      } else {
        for (const m of merged) {
          if (messageIsE2e(m) && !messageHasBody(m) && e2ePlain.has(m.id)) {
            m.body = e2ePlain.get(m.id);
            m._e2e = true;
            m._decryptOk = true;
          }
        }
      }
    } catch (err) {
      console.debug('thread gap repair failed', err);
    }
    if (gen !== loadGen || activeConvId !== convId) return;

    cachePut(convId, { messages: merged, pins, receipts, hasOlder });

    if (newer.length) {
      for (const m of newer) {
        if (!messagesEl?.querySelector(`[data-msg-id="${cssEscape(m.id)}"]`)) {
          await appendMessage(m);
        }
      }
    }

    const paintedRows = [...(messagesEl?.querySelectorAll('[data-msg-id]') || [])];
    const paintedIds = paintedRows.map((el) => el.dataset.msgId);
    const mergedIds = merged.map((m) => m.id);
    const same =
      paintedIds.length === mergedIds.length
      && paintedIds.every((id, i) => id === mergedIds[i]);
    // Wake/tab sync used to cache empty E2E bodies; same ids then skipped repaint
    // and left hollow bubbles until a full reload.
    const hollowE2e = paintedRows.some((el) => rowIsHollow(el));
    if (!same || hollowE2e) {
      paintThreadMessages(merged);
    }

    if (hasOlder && threadFits()) runAsync(() => loadOlderMessages(), 'loadOlderMessages');
    const last = merged.toReversed().find((msg) => !msg._e2e || msg._decryptOk);
    if (last) markRead(last);
  }

  async function openConversation(convId) {
    stickToEnd = true;
    window.AirdEnhancedSecure?.closeView?.();
    enhancedSecureView = false;
    setSelectMode(false);
    if (activeConvId && convId !== activeConvId) {
      pending.forEach(function (p) { revokePendingPreview(p); });
      pendingStore.clear();
      renderPending();
      resetVoiceCapture();
    }
    stopAllVoicePlayback();
    const gen = ++loadGen;
    setActiveConvId(convId);
    globalThis.AirdChatDock?.close?.(convId);
    clearTypingStatus();
    replyLabelCache.clear();
    loadingOlder = false;
    // Hide composer/thread upload UI unless this chat owns the in-flight upload.
    renderUploadProgressUi();
    const conv = conversations.find((c) => c.id === convId);
    setThreadHeader(conv || null);
    renderShelf(convId, me).catch(() => {});
    hideRequest();
    composer.classList.add('hidden');
    const cached = cacheGet(convId);
    const hadCache = !!(cached?.messages?.length);
    if (hadCache) {
      pins = cached.pins || [];
      receipts = cached.receipts || [];
      // Unknown older history until refresh says otherwise — never stick false
      // from a truncated cache or we stop loading on scroll-up.
      hasOlder = cached.hasOlder !== false;
      for (const m of cached.messages) {
        tagMine(m);
        if (messageIsE2e(m) && !messageHasBody(m) && e2ePlain.has(m.id)) {
          m.body = e2ePlain.get(m.id);
          m._decryptOk = true;
          m._e2e = true;
        }
      }
      paintThreadMessages(cached.messages);
      renderPins();
    } else {
      messagesEl.innerHTML = '<div class="chat-empty"><p>Loading…</p></div>';
    }
    renderConvList();
    setPollEnabled(true);
    setMobileView('thread');
    if (showRequest(conv)) {
      if (conv.request === 'outgoing') {
        try { await e2eReady(convId); } catch (err) { console.debug('e2e ready on request failed', err); }
      }
      clearMessagesView();
      messagesEl.innerHTML = '';
      const params = new URLSearchParams(location.search);
      params.set('c', convId);
      history.replaceState(null, '', `${location.pathname}?${params}`);
      renderUploadProgressUi();
      return;
    }
    composer.classList.remove('hidden');
    // Let the cached thread paint before key/network work blocks the turn.
    if (hadCache) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      if (gen !== loadGen) return;
    }
    try { await e2eReady(convId); } catch (err) { console.debug('e2e ready on openConversation failed', err); }
    if (gen !== loadGen) return;
    try {
      await refreshOpenThread(convId, gen, { fromCache: hadCache });
    } catch (err) {
      console.debug('refreshOpenThread failed', err);
      if (!hadCache && gen === loadGen) showEmptyThread();
    }
    if (gen !== loadGen) return;
    if (convFilter) runSearch(searchInput?.value || convFilter);
    const params = new URLSearchParams(location.search);
    params.set('c', convId);
    params.delete('attach');
    params.delete('attachDir');
    params.delete('attachBatch');
    history.replaceState(null, '', `${location.pathname}?${params}`);
    applyPendingBrowseAttach();
    renderUploadProgressUi();
  }

  function shareTargetRows(items, precheck) {
    return items.map((c) => {
      const kind = c.kind === 'group' ? '<span class="chat-share-kind">Group</span>' : '';
      const checked = c.id === precheck ? ' checked' : '';
      return `<label class="flex items-center gap-2 py-2 px-1"><input type="checkbox" data-share-conv value="${esc(c.id)}"${checked}> <span>${esc(convTitle(c))}</span>${kind}</label>`;
    }).join('');
  }

  function renderShareChips() {
    const box = qs('#chatShareChips');
    if (!box) return;
    if (!shareExtraUsers.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = shareExtraUsers.map((name) =>
      `<span class="chat-chip">${esc(name)}<button type="button" data-share-rm="${esc(name)}" aria-label="Remove ${esc(name)}">×</button></span>`
    ).join('');
    box.querySelectorAll('[data-share-rm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        shareExtraUsers = shareExtraUsers.filter((name) => name !== btn.dataset.shareRm);
        renderShareChips();
      });
    });
  }

  function addShareUser(username) {
    const name = (username || '').trim();
    if (!name || name === me || shareExtraUsers.includes(name)) return;
    const existing = conversations.find((c) => c.kind === 'dm' && c.peer_username === name);
    if (existing) {
      const box = qs(`#chatShareList input[data-share-conv][value="${CSS.escape(existing.id)}"]`);
      if (box) box.checked = true;
      return;
    }
    shareExtraUsers.push(name);
    renderShareChips();
  }

  function openShareTargets(precheck) {
    const dlg = qs('#chatShareTargets');
    if (!dlg || !pendingBrowseAttachQueue.length) return;
    const hint = qs('#chatShareTargetsHint');
    const names = pendingBrowseAttachQueue.map((item) => item.path.split('/').pop() || item.path);
    if (hint) hint.textContent = names.join(', ');
    const groups = conversations.filter((c) => c.kind === 'group');
    const people = conversations.filter((c) => c.kind !== 'group');
    const list = qs('#chatShareList');
    if (list) {
      const html = [
        groups.length ? `<p class="chat-share-head">Groups</p>${shareTargetRows(groups, precheck)}` : '',
        people.length ? `<p class="chat-share-head">People</p>${shareTargetRows(people, precheck)}` : '',
      ].join('');
      list.innerHTML = html || '<p class="text-sm opacity-60">No conversations yet. Add people below.</p>';
    }
    shareExtraUsers = [];
    renderShareChips();
    const groupBox = qs('#chatShareNewGroup');
    const groupTitle = qs('#chatShareGroupTitle');
    if (groupBox) groupBox.checked = false;
    if (groupTitle) {
      groupTitle.hidden = true;
      groupTitle.value = '';
    }
    if (qs('#chatShareUser')) qs('#chatShareUser').value = '';
    dlg.showModal();
  }

  function selectedSharePeople() {
    const names = new Set(shareExtraUsers);
    qs('#chatShareList')?.querySelectorAll('[data-share-conv]:checked').forEach((box) => {
      const conv = conversations.find((c) => c.id === box.value);
      if (conv?.kind === 'dm' && conv.peer_username) names.add(conv.peer_username);
    });
    names.delete(me);
    return [...names];
  }

  async function deliverBrowseFiles(convId, staged) {
    const fd = new FormData();
    staged.forEach((item) => fd.append('source_path', item.path));
    await uploadChatForm(convId, fd);
  }

  async function sendShareTargets() {
    const btn = qs('#chatShareSend');
    const convIds = [...(qs('#chatShareList')?.querySelectorAll('[data-share-conv]:checked') || [])].map((box) => box.value);
    const makeGroup = !!qs('#chatShareNewGroup')?.checked;
    const people = selectedSharePeople();
    if (!convIds.length && !shareExtraUsers.length && !makeGroup) {
      alert('Select at least one person or group.');
      return;
    }
    if (makeGroup && people.length < 2) {
      alert('A group needs at least two people.');
      return;
    }
    const staged = pendingBrowseAttachQueue.map((item) => ({
      path: item.path,
      name: item.path.split('/').pop() || item.path,
    }));
    if (btn) btn.disabled = true;
    const errors = [];
    const sent = [];
    try {
      if (!makeGroup) {
        for (const username of shareExtraUsers) {
          try {
            const data = await api('/api/chat/conversations', {
              method: 'POST',
              body: JSON.stringify({ username }),
            });
            const id = data.conversation?.id;
            if (id && !convIds.includes(id)) convIds.push(id);
          } catch (err) {
            errors.push(`${username}: ${err.message}`);
          }
        }
      }
      if (makeGroup) {
        try {
          const title = qs('#chatShareGroupTitle')?.value.trim() || 'Group';
          const data = await api('/api/chat/conversations', {
            method: 'POST',
            body: JSON.stringify({ title, members: people }),
          });
          if (data.conversation?.id) convIds.push(data.conversation.id);
        } catch (err) {
          errors.push(`Group: ${err.message}`);
        }
      }
      for (const convId of convIds) {
        try {
          await deliverBrowseFiles(convId, staged);
          sent.push(convId);
        } catch (err) {
          const conv = conversations.find((c) => c.id === convId);
          errors.push(`${conv ? convTitle(conv) : 'Chat'}: ${err.message}`);
        }
      }
    } finally {
      if (btn) btn.disabled = false;
    }
    if (sent.length) {
      pendingBrowseAttachQueue = [];
      qs('#chatShareTargets')?.close();
      await loadConversations();
      await openConversation(sent[0]);
    }
    if (errors.length) alert(errors.join('\n'));
  }

  function applyPendingBrowseAttach() {
    if (!pendingBrowseAttachQueue.length || !activeConvId) return;
    const gate = canAttachFiles();
    if (!gate.ok) {
      setE2eStatus(gate.reason);
      return;
    }
    for (const item of pendingBrowseAttachQueue) {
      attachFromBrowse(item.path, item.isDir);
    }
    pendingBrowseAttachQueue = [];
    setE2eStatus('');
  }

  function markRead(msg) {
    const WS = window.AirdChatWS;
    if (document.visibilityState !== 'visible' || !WS?.isOpen() || !activeConvId) return;
    if (msg._e2e && !msg._decryptOk) return;
    WS.send({
      type: 'chat_read',
      conversation_id: activeConvId,
      message_id: msg.id,
      decrypted: !!(msg._e2e && msg._decryptOk),
    });
    runAsync(() => loadConversations(), 'loadConversations');
  }

  function markLatestVisibleRead() {
    if (enhancedSecureView || document.visibilityState !== 'visible') return;
    const rows = [...(messagesEl?.querySelectorAll('[data-msg-id]') || [])];
    const row = rows.toReversed().find((item) => (
      item.dataset.e2e !== '1' || item.dataset.decryptOk === '1'
    ));
    if (!row) return;
    markRead({
      id: row.dataset.msgId,
      _e2e: row.dataset.e2e === '1',
      _decryptOk: row.dataset.decryptOk === '1',
    });
  }

  function onWsChatMessage(data) {
    if (enhancedSecureView) {
      runAsync(() => loadConversations(), 'loadConversations');
      runAsync(() => updateNavBadge(), 'updateNavBadge');
      return;
    }
    if (!data.message) return;
    const msg = tagMine({ ...data.message });
    if (msg.conversation_id === activeConvId) {
      if (!messagesEl?.querySelector(`[data-msg-id="${cssEscape(msg.id)}"]`)) {
        appendMessage(msg).then(() => markRead(msg)).catch((err) => {
          console.debug('appendMessage failed', err);
        });
      } else {
        prepareMessage(msg).then(() => {
          cacheUpsert(msg.conversation_id, msg);
        }).catch((err) => console.debug('cache upsert prepare failed', err));
      }
    } else if (msg.conversation_id) {
      // Merge preserves any decrypted body already in the thread cache.
      cacheUpsert(msg.conversation_id, msg);
    }
    runAsync(() => loadConversations(), 'loadConversations');
    runAsync(() => updateNavBadge(), 'updateNavBadge');
  }

  function clearTypingStatus() {
    if (!typingStatus) return;
    typingStatus.textContent = '';
    typingStatus.hidden = true;
    typingStatus.classList.add('hidden');
    clearTimeout(typingTimer);
    typingTimer = null;
  }

  function onWsTyping(data) {
    if (enhancedSecureView || data.conversation_id !== activeConvId) return;
    if (data.username === me || !typingStatus) return;
    typingStatus.textContent = `${userLabel(data.username, activeConv()) || data.username} is typing…`;
    typingStatus.hidden = false;
    typingStatus.classList.remove('hidden');
    clearTimeout(typingTimer);
    typingTimer = setTimeout(clearTypingStatus, 1500);
  }

  const WS_HANDLERS = {
    chat_message: onWsChatMessage,
    chat_message_deleted: (data) => {
      const mid = data.message_id || data.id;
      if (!enhancedSecureView) {
        if (data.conversation_id && data.conversation_id !== activeConvId) {
          cacheRemove(data.conversation_id, mid);
        } else if (data.conversation_id === activeConvId) {
          removeMessageEl(mid, data.conversation_id);
        }
      }
      runAsync(() => loadConversations(), 'loadConversations');
      runAsync(() => updateNavBadge(), 'updateNavBadge');
    },
    chat_message_edited: (data) => {
      if (enhancedSecureView) return;
      if (data.message?.conversation_id === activeConvId) {
        seedMessageBody(data.message);
        replaceMessage(data.message).catch((err) => {
          console.debug('replaceMessage failed', err);
        });
      } else if (data.message?.conversation_id) {
        cacheUpsert(data.message.conversation_id, data.message);
      }
    },
    chat_reaction: (data) => {
      if (enhancedSecureView) return;
      if (data.conversation_id === activeConvId) applyReactions(data.message_id, data.reactions || []);
    },
    chat_receipt: (data) => {
      if (enhancedSecureView || data.conversation_id !== activeConvId) return;
      const prev = receipts.find((r) => r.username === data.username) || {};
      receipts = receipts.filter((r) => r.username !== data.username);
      receipts.push(mergeReadReceipt(prev, data));
      refreshSeenIndicators();
    },
    chat_delivered: (data) => {
      if (enhancedSecureView || data.conversation_id !== activeConvId) return;
      const prev = receipts.find((r) => r.username === data.username) || {};
      receipts = receipts.filter((r) => r.username !== data.username);
      receipts.push({
        ...prev,
        username: data.username,
        last_delivered_id: data.message_id,
        last_delivered_at: new Date().toISOString(),
      });
      refreshSeenIndicators();
    },
    chat_pin: (data) => {
      if (enhancedSecureView || data.conversation_id !== activeConvId) return;
      pins = data.pins || [];
      renderPins();
    },
    chat_unpin: (data) => {
      if (enhancedSecureView || data.conversation_id !== activeConvId) return;
      pins = data.pins || [];
      renderPins();
    },
    chat_presence: (data) => {
      const online = !!data.online;
      const changed = presence[data.username] !== online;
      presence[data.username] = online;
      if (changed) renderConvList();
      if (!enhancedSecureView && activeConvId) setThreadHeader(activeConv());
    },
    chat_notify: (data) => {
      runAsync(() => updateNavBadge(data.unread_total), 'updateNavBadge');
      if (!enhancedSecureView && data.conversation_id === activeConvId) {
        syncNewMessages().catch((err) => { console.debug('chat_notify sync failed', err); });
      }
      runAsync(() => loadConversations(), 'loadConversations');
    },
    chat_ws_close: () => setPollEnabled(true),
    chat_ws_open: () => {
      setPollEnabled(!!activeConvId);
      if (activeConvId) syncNewMessages().catch((err) => { console.debug('chat resync failed', err); });
    },
    chat_wake: () => {
      if (activeConvId) syncNewMessages().catch((err) => { console.debug('chat wake sync failed', err); });
    },
    chat_typing: onWsTyping,
    collab_update: (data) => {
      import('../collab-ui.js')
        .then((mod) => mod.refreshLive(data.kind, data.id, me))
        .catch(() => {});
      const ids = data.conversation_ids || [];
      if (!enhancedSecureView && activeConvId && ids.includes(activeConvId)) {
        renderShelf(activeConvId, me).catch(() => {});
      }
    },
    chat_e2e_key_ready: (data) => {
      const convId = data.conversation_id;
      if (!convId) return;
      const had = E2E?.hasConvKey?.(convId);
      e2eReady(convId).then((ok) => {
        if (!ok) return;
        runAsync(() => loadConversations(), 'loadConversations');
        if (convId === activeConvId && !had && !enhancedSecureView) {
          runAsync(() => reloadThreadAfterKey(convId), 'reloadThreadAfterKey');
        }
      }).catch((err) => console.debug('e2e key ready failed', err));
    },
    chat_group: (data) => {
      const convId = data.conversation_id;
      if (!convId) return;
      const row = conversations.find((c) => c.id === convId);
      if (!row) {
        loadConversations().catch((err) => console.debug('group profile refresh failed', err));
        return;
      }
      applyGroupProfile({
        ...row,
        title: typeof data.title === 'string' && data.title ? data.title : row.title,
        avatar_url: typeof data.avatar_url === 'string' ? data.avatar_url : row.avatar_url,
      });
    },
    chat_request: async (data) => {
      const convId = data.conversation_id;
      try {
        await loadConversations();
        if (!convId || convId !== activeConvId || enhancedSecureView) return;
        const conv = conversations.find((c) => c.id === convId);
        if (!conv) {
          setActiveConvId(null);
          hideRequest();
          composer?.classList.add('hidden');
          setThreadHeader(null);
          clearMessagesView();
          showEmptyThread();
          setMobileView('list');
          history.replaceState(null, '', location.pathname);
          return;
        }
        if (!conv.request) {
          try {
            await e2eReady(convId);
          } catch (err) {
            console.debug('e2e ready after accept failed', err);
          }
        }
        await openConversation(convId);
      } catch (err) {
        console.debug('chat request refresh failed', err);
      }
    },
  };

  function publishTabEvent(data) {
    if (!tabBus || !data?.type) return;
    if (!String(data.type).startsWith('chat_')) return;
    if (data.type === 'chat_wake' || data.type === 'chat_ws_open' || data.type === 'chat_ws_close') return;
    try {
      tabBus.postMessage({ from: tabId, data });
    } catch { /* private mode */ }
  }

  function handleWsEvent(data, opts = {}) {
    const handler = data?.type && WS_HANDLERS[data.type];
    if (handler) Promise.resolve(handler(data)).catch((err) => console.debug('chat ws handler failed', err));
    if (!opts.fromTab) publishTabEvent(data);
  }

  tabBus?.addEventListener('message', (ev) => {
    const payload = ev?.data;
    if (!payload || payload.from === tabId || !payload.data?.type) return;
    handleWsEvent(payload.data, { fromTab: true });
  });

  async function startConversation(username) {
    const name = (username || newUserInput?.value || '').trim();
    if (!name) return;
    hideUserSuggest();
    const data = await api('/api/chat/conversations', {
      method: 'POST',
      body: JSON.stringify({ username: name }),
    });
    if (newUserInput) newUserInput.value = '';
    setNewPanel(false);
    await loadConversations();
    const id = data.conversation?.id;
    if (id) runAsync(() => openConversation(id), 'openConversation');
  }

  function handleGroupChipRemove(e) {
    const rm = e.currentTarget.dataset.rm;
    groupPicks = groupPicks.filter((x) => x !== rm);
    renderGroupChips();
  }

  function renderGroupChips() {
    if (!groupChipsEl) return;
    if (!groupPicks.length) {
      groupChipsEl.hidden = true;
      groupChipsEl.innerHTML = '';
      return;
    }
    groupChipsEl.hidden = false;
    groupChipsEl.innerHTML = groupPicks.map((u) =>
      `<span class="chat-chip">${esc(u)}<button type="button" data-rm="${esc(u)}" aria-label="Remove ${esc(u)}">×</button></span>`
    ).join('');
    groupChipsEl.querySelectorAll('[data-rm]').forEach((btn) => {
      btn.addEventListener('click', handleGroupChipRemove);
    });
  }

  function addGroupPick(username) {
    const name = (username || '').trim();
    if (!name || name === me || groupPicks.includes(name)) return;
    groupPicks.push(name);
    renderGroupChips();
    if (newUserInput) newUserInput.value = '';
    hideUserSuggest();
  }

  function setNewMode(mode) {
    newMode = mode === 'group' ? 'group' : 'dm';
    document.querySelectorAll('.chat-new-tab').forEach((btn) => {
      const on = btn.dataset.new === newMode;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (groupFields) groupFields.hidden = newMode !== 'group';
    if (startBtn) startBtn.hidden = newMode !== 'dm';
    if (groupCreateBtn) groupCreateBtn.hidden = newMode !== 'group';
    if (newUserInput) newUserInput.placeholder = newMode === 'group' ? 'Add people…' : 'Find people…';
  }

  function setNewPanel(open) {
    if (!newPanel) return;
    newPanel.hidden = !open;
    if (open) {
      setNewMode(newMode);
      newUserInput?.focus();
    } else {
      hideUserSuggest();
    }
  }

  async function createGroup() {
    const title = qs('#chatGroupTitle')?.value.trim() || 'Group';
    const members = groupPicks.slice();
    if (!members.length) {
      alert('Add at least one person.');
      return;
    }
    const data = await api('/api/chat/conversations', {
      method: 'POST',
      body: JSON.stringify({ title, members }),
    });
    groupPicks = [];
    renderGroupChips();
    if (qs('#chatGroupTitle')) qs('#chatGroupTitle').value = '';
    setNewPanel(false);
    await loadConversations();
    if (data.conversation?.id) runAsync(() => openConversation(data.conversation.id), 'openConversation');
  }

  async function deleteMessage(messageId) {
    if (!activeConvId) return;
    const row = findMessageRow(messageId);
    if (!row?.classList.contains('chat-missed') && !confirm('Delete this message for everyone?')) return;
    await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}`, { method: 'DELETE' });
    removeMessageEl(messageId);
    selectedIds.delete(messageId);
    updateSelectBar();
    await loadConversations();
  }

  async function deleteSelectedMessages() {
    if (!activeConvId) return;
    const ids = [...selectedIds];
    if (!ids.length) return;
    const tip = `Delete ${ids.length} message${ids.length === 1 ? '' : 's'} for everyone?`;
    if (!confirm(tip)) return;
    for (const messageId of ids) {
      await api(`/api/chat/conversations/${activeConvId}/messages/${messageId}`, { method: 'DELETE' });
      removeMessageEl(messageId);
      selectedIds.delete(messageId);
    }
    setSelectMode(false);
    await loadConversations();
  }

  function handleUserSuggestPick(e, onPick) {
    const name = e.currentTarget.dataset.user || '';
    if (onPick) onPick(name);
    else if (newMode === 'group') addGroupPick(name);
    else startConversation(name).catch((err) => alert(err.message));
  }

  async function searchUsers(q, suggestEl, onPick) {
    const box = suggestEl || userSuggest;
    if (!box) return;
    const query = (q || '').trim();
    if (query.length < 2) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    try {
      const data = await api(`/api/users/search?q=${encodeURIComponent(query)}`);
      const users = (data.users || []).filter((u) => u.username !== me);
      if (!users.length) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }
      box.innerHTML = users.map((u) =>
        `<button type="button" class="w-full text-left px-3 py-2 hover:bg-base-200" data-user="${esc(u.username)}">${esc(u.username)}</button>`
      ).join('');
      box.classList.remove('hidden');
      box.querySelectorAll('[data-user]').forEach((btn) => {
        btn.addEventListener('click', (e) => handleUserSuggestPick(e, onPick));
      });
    } catch (err) {
      console.debug('user search failed', err);
      box.classList.add('hidden');
    }
  }

  function hideUserSuggest() {
    if (!userSuggest) return;
    userSuggest.classList.add('hidden');
    userSuggest.innerHTML = '';
  }

  function loadedMessageHits(query) {
    const q = query.toLowerCase();
    const hits = [];
    if (!messagesEl || !activeConvId) return hits;
    messagesEl.querySelectorAll('[data-msg-id]').forEach((row) => {
      const text = (row.querySelector('.aird-chat-bubble-body')?.innerText || '').replace(/\s+/g, ' ').trim();
      if (!text.toLowerCase().includes(q)) return;
      const sender = (row.querySelector('.chat-msg-name')?.textContent || me || '').trim();
      const idx = text.toLowerCase().indexOf(q);
      const start = Math.max(0, idx - 24);
      const snippet = (start ? '…' : '') + text.slice(start, start + 90);
      hits.push({
        id: row.dataset.msgId,
        conversation_id: activeConvId,
        sender,
        snippet,
      });
    });
    return hits.slice(0, 30);
  }

  function serverSearchHit(msg) {
    if (msg?.id == null || msg.id === '') return null;
    const sender = String(msg.sender || msg.sender_username || '').trim();
    let snippet = String(msg.snippet ?? '').replace(/\s+/g, ' ').trim();
    if (!snippet) {
      const body = String(msg.body ?? '').replace(/\s+/g, ' ').trim();
      snippet = body.length > 90 ? `${body.slice(0, 90)}…` : body;
    }
    return {
      id: String(msg.id),
      conversation_id: msg.conversation_id ? String(msg.conversation_id) : '',
      sender,
      snippet,
    };
  }

  function mergeSearchHits(localHits, remoteHits) {
    const seen = new Set(localHits.map((h) => String(h.id)));
    const merged = localHits.slice();
    remoteHits.forEach((hit) => {
      if (!hit?.id || seen.has(hit.id)) return;
      seen.add(hit.id);
      merged.push(hit);
    });
    return merged;
  }

  function searchHitTitle(hit) {
    const cid = hit.conversation_id || activeConvId;
    if (!cid || cid === activeConvId) return convTitle(activeConv()) || 'This chat';
    return convTitle(conversations.find((c) => c.id === cid)) || 'Chat';
  }

  function renderSearchHits(query, hits) {
    if (!searchResults) return;
    if (!query || !hits.length) {
      searchResults.classList.add('hidden');
      searchResults.innerHTML = '';
      return;
    }
    searchResults.innerHTML = hits.map((r) =>
      `<button type="button" class="chat-search-hit" data-mid="${esc(r.id)}" data-cid="${esc(r.conversation_id || '')}"><strong>${esc(r.sender)}</strong> <span class="opacity-60">${esc(searchHitTitle(r))}</span> ${esc(r.snippet)}</button>`
    ).join('');
    searchResults.classList.remove('hidden');
    searchResults.querySelectorAll('.chat-search-hit').forEach((btn) => {
      btn.addEventListener('click', () => openSearchHit(btn.dataset.mid, btn.dataset.cid));
    });
  }

  function openSearchHit(mid, cid) {
    if (!mid) return;
    searchSeq += 1;
    searchResults?.classList.add('hidden');
    if (cid && cid !== activeConvId) {
      runAsync(async () => {
        await openConversation(cid);
        if (activeConvId === cid) await jumpTo(mid);
      }, 'searchHit');
      return;
    }
    void jumpTo(mid);
  }

  function runSearch(q) {
    const query = (q || '').trim();
    convFilter = query;
    const localHits = query ? loadedMessageHits(query) : [];
    convFilterKeepId = localHits.length ? activeConvId : '';
    renderConvList();
    const seq = ++searchSeq;
    if (!searchResults) return;
    renderSearchHits(query, localHits);
    if (query.length < 2) return;
    api(`/api/chat/search?q=${encodeURIComponent(query)}`).then((data) => {
      if (seq !== searchSeq) return;
      const freshLocal = loadedMessageHits(query);
      const remote = (Array.isArray(data?.results) ? data.results : []).map(serverSearchHit).filter(Boolean);
      renderSearchHits(query, mergeSearchHits(freshLocal, remote));
    }).catch((err) => {
      console.debug('message search failed', err);
    });
  }

  newUserInput?.addEventListener('input', () => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(() => {
      searchUsers(newUserInput.value).catch((err) => console.debug('searchUsers failed', err));
    }, 250);
  });
  searchInput?.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(searchInput.value), 120);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.chat-new-user-wrap')) hideUserSuggest();
    if (!e.target.closest('#chatMemberModal')) memberSuggest?.classList.add('hidden');
  });

  const ENTER_SEND_KEY = 'aird-chat-enter-to-send';

  function enterToSendEnabled() {
    const stored = localStorage.getItem(ENTER_SEND_KEY);
    return stored === null ? true : stored === '1';
  }

  async function sendEnhancedSecureEditorMessage() {
    const text = editorMessageBody();
    const hasText = text.trim().length > 0;
    if (!hasText && !pending.length) return;
    const paths = pending.filter((item) => item.path);
    const blobs = pending.filter((item) => item.file).map((item) => item.file);
    if (paths.length) {
      setE2eStatus('Browse paths cannot be sent in Enhanced Secure Chat. Upload or paste the file instead.');
      return;
    }
    pending.forEach((item) => revokePendingPreview(item));
    const staged = pendingStore.take();
    const reply = replyToId ? { id: replyToId } : null;
    renderPending();
    try {
      await window.AirdEnhancedSecure.sendMessage({ text, files: blobs, reply });
      clearReply();
      if (editor) editor.innerHTML = '';
      setE2eStatus('');
    } catch (err) {
      staged.forEach((item) => {
        if (item.path) pendingStore.stagePath(item.path, { isDir: item.isDir });
        else if (item.file) pendingStore.stageBlob(item.file);
      });
      renderPending();
      if (hasText && editor) {
        if (/<(strong|em|b|i|a|code|br)\b/i.test(text)) editor.innerHTML = text;
        else editor.textContent = text;
      }
      setE2eStatus(err.message || 'Could not send.');
    } finally {
      staged.forEach(revokePendingPreview);
    }
  }

  async function encryptOutgoingBody(body) {
    if (!E2E?.ready()) {
      setE2eStatus('Waiting for the chat key…');
      return null;
    }
    const convId = activeConvId;
    let e2e = null;
    try {
      e2e = await E2E.encrypt(convId, body);
    } catch {
      const ok = await e2eReady(convId);
      if (!ok) return null;
      e2e = await E2E.encrypt(convId, body);
    }
    e2eReady(convId).catch((err) => console.debug('e2e sync after send', err));
    const mentions = extractMentions(body, activeConv());
    return { e2e, mentions };
  }

  let callChatHome = null;

  async function mountCallChat(host, convId) {
    const body = document.querySelector('.chat-thread-body');
    if (!body || !host) return false;
    if (body.parentElement !== host) {
      callChatHome = body.parentElement;
      host.appendChild(body);
    }
    if (convId && convId !== activeConvId) await openConversation(convId);
    return body.parentElement === host;
  }

  function releaseCallChat() {
    const body = document.querySelector('.chat-thread-body');
    if (!body || !callChatHome || body.parentElement === callChatHome) return;
    callChatHome.appendChild(body);
  }

  function formatUploadSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
    return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
  }

  let activeUpload = null;

  function uploadChatForm(convId, fd, onProgress) {
    return new Promise((resolve, reject) => {
      const target = new URL(`/api/chat/conversations/${convId}/attach`, globalThis.location.origin);
      const xhr = new XMLHttpRequest();
      activeUpload = xhr;
      const finish = () => {
        if (activeUpload === xhr) activeUpload = null;
      };
      xhr.open('POST', `${target.pathname}${target.search}`);
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.setRequestHeader('X-XSRFToken', getXSRFToken());
      xhr.upload.addEventListener('progress', (ev) => {
        onProgress?.(ev.loaded, ev.lengthComputable ? ev.total : 0);
      });
      xhr.addEventListener('load', () => {
        finish();
        let json = {};
        try { json = JSON.parse(xhr.responseText); } catch { json = { error: xhr.responseText }; }
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(json.error || xhr.responseText || `HTTP ${xhr.status}`));
          return;
        }
        resolve(json);
      });
      xhr.addEventListener('error', () => {
        finish();
        reject(new Error('Upload failed'));
      });
      xhr.addEventListener('abort', () => {
        finish();
        const err = new Error('Upload stopped');
        err.stopped = true;
        reject(err);
      });
      xhr.send(fd);
    });
  }

  function stopActiveUpload() {
    activeUpload?.abort();
  }

  function uploadNames(staged) {
    if (staged.length === 1) return staged[0].name || 'file';
    return `${staged.length} files`;
  }

  function paintUploadSlot(root, label, pct, detail) {
    if (!root) return;
    let name = root.querySelector('.chat-upload-label');
    let track = root.querySelector('.chat-upload-track');
    let fill = root.querySelector('.chat-upload-fill');
    let meta = root.querySelector('.chat-upload-meta');
    if (!name || !track || !fill || !meta) {
      root.innerHTML = `<div class="chat-upload-head"><div class="chat-upload-label"></div>`
        + `<button type="button" class="chat-upload-stop">Stop</button></div>`
        + `<div class="chat-upload-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">`
        + `<div class="chat-upload-fill"></div></div>`
        + `<div class="chat-upload-meta"></div>`;
      name = root.querySelector('.chat-upload-label');
      track = root.querySelector('.chat-upload-track');
      fill = root.querySelector('.chat-upload-fill');
      meta = root.querySelector('.chat-upload-meta');
    }
    name.textContent = label;
    track.setAttribute('aria-valuenow', String(pct));
    fill.style.width = `${pct}%`;
    meta.textContent = detail;
  }

  function hideUploadProgressUi() {
    document.getElementById('chatUploadStatus')?.remove();
    document.getElementById('chatUploadProgress')?.remove();
  }

  function renderUploadProgressUi() {
    const state = uploadProgressState;
    if (!state || state.convId !== activeConvId) {
      hideUploadProgressUi();
      return;
    }
    const { label, pct, detail } = state;
    let status = document.getElementById('chatUploadStatus');
    if (!status && editor) {
      status = document.createElement('div');
      status.id = 'chatUploadStatus';
      status.className = 'chat-upload-status';
      status.dataset.convId = state.convId;
      editor.before(status);
    }
    if (status) {
      status.dataset.convId = state.convId;
      status.hidden = false;
      paintUploadSlot(status, label, pct, detail);
    }
    if (!messagesEl) return;
    messagesEl.querySelector('.chat-empty')?.remove();
    let row = document.getElementById('chatUploadProgress');
    if (!row) {
      row = document.createElement('div');
      row.id = 'chatUploadProgress';
      row.className = 'chat-msg-row chat-msg-row--mine chat-upload-row';
      row.dataset.convId = state.convId;
      row.innerHTML = `${avatarHtml(me, '', me)}<div class="chat-msg-stack"><div class="aird-chat-bubble aird-chat-bubble--mine"><div class="aird-chat-bubble-body chat-upload-slot"></div></div></div>`;
      messagesEl.appendChild(row);
      scrollToEnd();
    }
    row.dataset.convId = state.convId;
    paintUploadSlot(row.querySelector('.chat-upload-slot'), label, pct, detail);
    if (messagesEl.lastElementChild !== row) messagesEl.appendChild(row);
  }

  function paintUploadProgress(staged, loaded, total, convId) {
    const label = uploadNames(staged);
    const known = total > 0;
    const pct = known ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
    const detail = !known
      ? 'Uploading…'
      : (pct >= 100
        ? 'Finishing…'
        : `Uploading ${pct}% · ${formatUploadSize(loaded)} / ${formatUploadSize(total)}`);
    uploadProgressState = { convId, label, pct, detail };
    renderUploadProgressUi();
  }

  function clearUploadProgress() {
    uploadProgressState = null;
    hideUploadProgressUi();
  }

  async function postStagedAttachments(staged, { e2e, mentions, hasText, body, reply, convId }) {
    const fd = new FormData();
    if (e2e) {
      fd.append('e2e', JSON.stringify(e2e));
      fd.append('mentions', JSON.stringify(mentions));
    } else if (hasText) {
      fd.append('caption', body);
    }
    if (reply) fd.append('reply_to_id', reply);
    if (staged.length && staged.every((item) => item.voice)) {
      fd.append('media_kind', 'voice');
    }
    for (const item of staged) {
      if (item.path) fd.append('source_path', item.path);
      else fd.append('file', item.file, item.file.name);
    }
    paintUploadProgress(staged, 0, 0, convId);
    await uploadChatForm(convId, fd, (loaded, total) => paintUploadProgress(staged, loaded, total, convId));
    clearUploadProgress();
    if (activeConvId === convId) await openConversation(convId);
    await loadConversations();
  }

  async function sendTextOverWire({ e2e, mentions, body, reply }) {
    const payload = e2e
      ? { type: 'chat_send', conversation_id: activeConvId, e2e, mentions, reply_to_id: reply }
      : { type: 'chat_send', conversation_id: activeConvId, body, reply_to_id: reply };
    const WS = window.AirdChatWS;
    if (WS?.isOpen() && WS.send(payload)) return false;
    await api(`/api/chat/conversations/${activeConvId}/messages`, {
      method: 'POST',
      body: JSON.stringify(e2e
        ? { type: 'text', e2e, mentions, reply_to_id: reply }
        : { type: 'text', body, reply_to_id: reply }),
    });
    return true;
  }

  function editorPlainText() {
    if (!editor) return '';
    return (editor.innerText || '')
      .replaceAll('\u00a0', ' ')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\n+|\n+$/g, '');
  }

  function editorMessageBody() {
    const plain = editorPlainText();
    if (!plain.trim()) return '';
    return sanitizeMessageHtml(editor?.innerHTML || '') || plain;
  }

  async function sendEditorMessage() {
    if (window.AirdEnhancedSecure?.viewing()) {
      await sendEnhancedSecureEditorMessage();
      return;
    }
    if (!activeConvId || !editor) return;
    const body = editorMessageBody();
    const hasText = body.trim().length > 0;
    if (!hasText && !pending.length) return;
    if (uploading) return;
    const reply = replyToId;
    const stagedPreview = pending.slice();
    if (hasText && !stagedPreview.length) {
      const pendingId = showOutgoing(body, reply);
      editor.innerHTML = '';
      clearReply();
      hidePathSuggest();
      try {
        const encrypted = await encryptOutgoingBody(body);
        if (!encrypted) throw new Error('Waiting for the chat key…');
        linkMentionTokens(activeConvId, body).then(() => renderShelf(activeConvId, me)).catch(() => {});
        const sentHttp = await sendTextOverWire({
          e2e: encrypted.e2e,
          mentions: encrypted.mentions,
          body,
          reply,
        });
        if (sentHttp) {
          dropOutgoing(pendingId);
          await openConversation(activeConvId);
          await loadConversations();
        }
      } catch (err) {
        dropOutgoing(pendingId);
        if (editor) editor.textContent = body;
        if (reply) setReply(reply);
        setE2eStatus(err.message || 'Could not send.');
      }
      return;
    }
    let e2e = null;
    let mentions = [];
    if (hasText) {
      try {
        const encrypted = await encryptOutgoingBody(body);
        if (!encrypted) return;
        e2e = encrypted.e2e;
        mentions = encrypted.mentions;
      } catch (err) {
        setE2eStatus(err.message || 'Could not encrypt this message.');
        return;
      }
    } else if (stagedPreview.length) {
      try {
        const encrypted = await encryptOutgoingBody('');
        if (!encrypted) {
          setE2eStatus('Waiting for the chat key…');
          return;
        }
        e2e = encrypted.e2e;
        mentions = encrypted.mentions;
      } catch (err) {
        setE2eStatus(err.message || 'Could not encrypt this message.');
        return;
      }
    }
    pending.forEach(function (p) { revokePendingPreview(p); });
    const staged = pendingStore.take();
    renderPending();
    editor.innerHTML = '';
    clearReply();
    hidePathSuggest();
    if (staged.length) {
      const convId = activeConvId;
      uploading = true;
      try {
        await postStagedAttachments(staged, { e2e, mentions, hasText, body, reply, convId });
      } catch (err) {
        clearUploadProgress();
        for (const item of staged) {
          if (item.path) pendingStore.stagePath(item.path, { isDir: item.isDir });
          else if (item.file) pendingStore.stageBlob(item.file);
        }
        renderPending();
        if (hasText && editor) editor.textContent = body;
        if (reply) setReply(reply);
        setE2eStatus(err.stopped ? 'Upload stopped' : (err.message || 'Upload failed'));
      } finally {
        uploading = false;
        staged.forEach(revokePendingPreview);
      }
      return;
    }
  }

  composer?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await sendEditorMessage();
  });

  function pathPopupVisible() {
    const box = getPathSuggest();
    return !!(box && !box.hidden);
  }

  async function attachComposerSelection(info) {
    if (!info) info = caretPathToken();
    if (!info) return false;
    let hit = pathSuggestHits[pathSuggestIdx];
    if (!hit) {
      const result = await bashComplete(info.token);
      const parsed = parsePathInput(info.token);
      const prefix = (parsed.prefix || '').toLowerCase();
      hit = result.hits.find((f) => f.name.toLowerCase() === prefix)
        || (result.unique ? result.hits[0] : null)
        || result.hits[0];
    }
    if (!hit) return false;
    await stagePathHit(info, hit);
    return true;
  }

  function handleEditorPathKeys(e, tokenInfo) {
    if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      const info = tokenInfo || caretPathToken();
      const hit = pathSuggestHits[pathSuggestIdx];
      if (hit?.is_dir && !e.shiftKey && info) {
        applyPathHit(info, hit).catch((err) => alert(err.message));
        return true;
      }
      completeComposerPath(info, e.shiftKey).catch((err) => alert(err.message));
      return true;
    }
    if (e.key === 'ArrowDown' && pathSuggestHits.length) {
      e.preventDefault();
      pathSuggestIdx = (pathSuggestIdx + 1) % pathSuggestHits.length;
      renderPathSuggest(tokenInfo);
      return true;
    }
    if (e.key === 'ArrowUp' && pathSuggestHits.length) {
      e.preventDefault();
      pathSuggestIdx = (pathSuggestIdx - 1 + pathSuggestHits.length) % pathSuggestHits.length;
      renderPathSuggest(tokenInfo);
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'NumpadEnter') && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      attachComposerSelection(tokenInfo).catch((err) => alert(err.message));
      return true;
    }
    if (e.key === 'Escape' && (pathSuggestHits.length || pathPopupVisible())) {
      e.preventDefault();
      hidePathSuggest();
      return true;
    }
    return false;
  }

  function mentionCtx() {
    return {
      anchor: document.querySelector('.chat-editor-wrap'),
      convId: () => activeConvId,
      token: caretPathToken,
      replace: replaceCaretToken,
      onLinked: () => renderShelf(activeConvId, me).catch(() => {}),
    };
  }

  editor?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      const key = e.key.toLowerCase();
      if (key === 'b' || key === 'i') {
        e.preventDefault();
        e.stopPropagation();
        execEditorCommand(key === 'b' ? 'bold' : 'italic');
        return;
      }
    }
    const tokenInfo = caretPathToken();
    if (collabMentionKey(e, tokenInfo, mentionCtx())) return;
    const pathMode = (tokenInfo && looksLikePath(tokenInfo.token) && !triggerFromToken(tokenInfo.token)) || pathPopupVisible();
    if (pathMode && handleEditorPathKeys(e, tokenInfo)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && enterToSendEnabled()) {
      e.preventDefault();
      sendEditorMessage().catch((err) => alert(err.message));
      return;
    }
    const enhancedRoom = window.AirdEnhancedSecure?.viewing?.();
    if (enhancedRoom) {
      window.AirdChatWS?.send({ type: 'enhanced_typing', room_id: enhancedRoom });
    } else if (activeConvId) {
      window.AirdChatWS?.send({ type: 'chat_typing', conversation_id: activeConvId });
    }
  }, true);

  editor?.addEventListener('input', (e) => {
    if (!e.isComposing) liveFormat();
    syncFormatButtons();
    attachEditorImages();
    window.requestAnimationFrame(() => {
      const text = editor.innerText || '';
      const at = text.split(/\s/).pop() || '';
      const tokenInfo = caretPathToken();
      if (tokenInfo && triggerFromToken(tokenInfo.token)) {
        hidePathSuggest();
        updateCollabMention(tokenInfo, mentionCtx()).catch(() => {});
        return;
      }
      hideCollabMentions();
      if (tokenInfo && looksLikePath(tokenInfo.token)) {
        updateComposerPathSuggest(tokenInfo).catch((err) => {
          console.debug('path suggest update failed', err);
        });
        return;
      }
      hidePathSuggest();
      if (at.startsWith('@') && at.length > 1 && activeConv()?.kind === 'group') {
        const q = at.slice(1).toLowerCase();
        const hits = (activeConv().members || []).filter((m) => m.username !== me && m.username.toLowerCase().includes(q));
        if (hits.length && mentionSuggest) {
          mentionSuggest.innerHTML = hits.map((m) => `<button type="button" data-user="${esc(m.username)}">@${esc(m.username)}</button>`).join('');
          mentionSuggest.classList.remove('hidden');
          mentionSuggest.querySelectorAll('[data-user]').forEach((btn) => {
            btn.addEventListener('click', handleMentionPick);
          });
          return;
        }
      }
      mentionSuggest?.classList.add('hidden');
    });
  });

  function handleMentionPick(e) {
    const username = e.currentTarget.dataset.user || '';
    const html = editor.innerHTML;
    const at = html.lastIndexOf('@');
    const prefix = at >= 0 ? html.slice(0, at) : html;
    editor.innerHTML = `${prefix}@${username}&nbsp;`;
    mentionSuggest.classList.add('hidden');
    editor.focus();
  }

  function wrapEditorSelection(tagName, attrs = {}) {
    const sel = window.getSelection();
    if (!sel?.rangeCount || !editor?.contains(sel.anchorNode)) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) return;
    const el = document.createElement(tagName);
    Object.entries(attrs).forEach(([key, val]) => el.setAttribute(key, val));
    try {
      range.surroundContents(el);
    } catch {
      const fragment = range.extractContents();
      el.appendChild(fragment);
      range.insertNode(el);
    }
    sel.removeAllRanges();
    const next = document.createRange();
    next.selectNodeContents(el);
    next.collapse(false);
    sel.addRange(next);
  }

  let applyingFormat = false;

  function fontWeightNum(value) {
    if (value === 'bold' || value === 'bolder') return 700;
    if (value === 'normal' || value === 'lighter') return 400;
    const n = Number(value);
    return Number.isFinite(n) ? n : 400;
  }

  function syncFormatButtons() {
    const sel = window.getSelection();
    const inside = !!(editor && sel?.anchorNode && editor.contains(sel.anchorNode));
    let bold = false;
    let italic = false;
    if (inside) {
      try {
        bold = document.queryCommandState('bold');
        italic = document.queryCommandState('italic');
      } catch { /* selection outside a form control */ }
      // Chrome reports bold as on for italic text. Use the real weight then.
      if (bold && italic && editor) {
        const node = sel.anchorNode;
        const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        const weight = el ? fontWeightNum(getComputedStyle(el).fontWeight) : 400;
        bold = weight > fontWeightNum(getComputedStyle(editor).fontWeight);
      }
    }
    document.querySelector('.chat-toolbar [data-cmd="bold"]')?.classList.toggle('is-on', bold);
    document.querySelector('.chat-toolbar [data-cmd="italic"]')?.classList.toggle('is-on', italic);
  }

  function replaceFormatTail(node, end, len, tag, inner) {
    applyingFormat = true;
    try {
      const range = document.createRange();
      range.setStart(node, Math.max(0, end - len));
      range.setEnd(node, end);
      range.deleteContents();
      const el = document.createElement(tag);
      el.textContent = inner;
      range.insertNode(el);
      const sel = window.getSelection();
      const next = document.createRange();
      next.setStartAfter(el);
      next.collapse(true);
      sel?.removeAllRanges();
      sel?.addRange(next);
      rememberEditorRange();
    } finally {
      applyingFormat = false;
    }
  }

  function liveFormat() {
    if (applyingFormat || !editor) return;
    const sel = window.getSelection();
    if (!sel?.rangeCount || !sel.isCollapsed) return;
    const node = sel.anchorNode;
    if (!node || node.nodeType !== Node.TEXT_NODE || !editor.contains(node)) return;
    const end = sel.anchorOffset;
    const text = node.data.slice(0, end);
    if (!text.endsWith('*')) return;
    const bold = text.match(/\*\*([^*\n]{1,200})\*\*$/);
    if (bold?.[1].trim()) {
      replaceFormatTail(node, end, bold[0].length, 'strong', bold[1]);
      return;
    }
    const italic = text.match(/(?:^|\s)\*([^*\n]{1,200})\*$/);
    if (italic?.[1].trim()) replaceFormatTail(node, end, italic[1].length + 2, 'em', italic[1]);
  }

  function execEditorCommand(cmd, value) {
    if (!editor) return;
    editor.focus();
    placeCaretInEditor();
    if (cmd === 'bold' || cmd === 'italic') {
      if (!document.execCommand(cmd)) wrapEditorSelection(cmd === 'bold' ? 'strong' : 'em');
    } else if (cmd === 'createLink' && value) {
      const sel = window.getSelection();
      if (!sel?.rangeCount || sel.getRangeAt(0).collapsed) return;
      if (!document.execCommand('createLink', false, value)) {
        wrapEditorSelection('a', { href: value, rel: 'noopener noreferrer', target: '_blank' });
      }
    }
    syncFormatButtons();
  }

  function insertTextAtCaret(text) {
    const sel = window.getSelection();
    if (!sel?.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (editor && !editor.contains(range.startContainer)) return;
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  document.querySelectorAll('.chat-toolbar [data-cmd]').forEach((btn) => {
    btn.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      rememberEditorRange();
    });
  });

  document.addEventListener('selectionchange', () => syncFormatButtons());

  document.querySelectorAll('.chat-toolbar [data-cmd], [data-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cmd = btn.dataset.cmd;
      if (cmd === 'link') {
        const url = prompt('URL');
        if (url) execEditorCommand('createLink', url);
      } else if (cmd) {
        execEditorCommand(cmd);
      }
      editor?.focus();
    });
  });

  const emojiBtn = qs('#chatEmojiBtn');
  const emojiPicker = qs('#chatEmojiPicker');
  let emojiMode = { type: 'insert' };
  let emojiUi = null;
  let emojiLoading = null;

  function ensureEmojiUi() {
    if (emojiUi) return Promise.resolve(emojiUi);
    if (!emojiPicker) return Promise.resolve(null);
    emojiLoading ||= import('../emoji-picker.js').then((mod) => {
      emojiUi = mod.mountEmojiPicker(emojiPicker, (emoji) => {
        if (emojiMode.type === 'react' && emojiMode.id) {
          react(emojiMode.id, emoji).catch((err) => alert(err.message));
          hideEmojiPicker();
          return;
        }
        insertEmoji(emoji);
      });
      return emojiUi;
    }).catch((err) => {
      emojiLoading = null;
      console.debug('emoji picker load failed', err);
      return null;
    });
    return emojiLoading;
  }

  ensureEmojiUi();

  let editorRange = null;

  function rememberEditorRange() {
    const sel = window.getSelection();
    if (!editor || !sel?.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!editor.contains(range.startContainer)) return;
    editorRange = range.cloneRange();
  }

  function placeCaretInEditor() {
    const sel = window.getSelection();
    if (!editor || !sel) return;
    if (editorRange && editor.contains(editorRange.startContainer)) {
      sel.removeAllRanges();
      sel.addRange(editorRange);
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  editor?.addEventListener('keyup', rememberEditorRange);
  editor?.addEventListener('mouseup', rememberEditorRange);
  editor?.addEventListener('input', rememberEditorRange);

  function insertEmoji(ch) {
    if (!editor) return;
    editor.focus();
    placeCaretInEditor();
    insertTextAtCaret(ch);
    rememberEditorRange();
  }

  function hideEmojiPicker() {
    if (!emojiPicker) return;
    emojiPicker.hidden = true;
    emojiPicker.classList.add('hidden');
  }

  function placeEmojiPicker(anchor) {
    const box = (anchor || emojiPicker.parentElement || editor)?.getBoundingClientRect();
    if (!box) return;
    const width = Math.min(352, window.innerWidth - 16);
    const height = Math.min(320, Math.round(window.innerHeight * 0.5));
    let left = Math.min(Math.max(8, box.left), window.innerWidth - width - 8);
    let top = box.top - height - 8;
    if (top < 8) top = Math.min(box.bottom + 8, window.innerHeight - height - 8);
    emojiPicker.style.width = `${width}px`;
    emojiPicker.style.height = `${height}px`;
    emojiPicker.style.left = `${left}px`;
    emojiPicker.style.top = `${Math.max(8, top)}px`;
  }

  function openEmojiPicker(mode, anchor) {
    if (!emojiPicker) return;
    hideGifPicker();
    const anchorEl = anchor || qs('.chat-editor-wrap') || editor;
    emojiMode = mode || { type: 'insert' };
    rememberEditorRange();
    if (emojiPicker.parentElement !== document.body) document.body.appendChild(emojiPicker);
    emojiPicker.hidden = false;
    emojiPicker.classList.remove('hidden');
    placeEmojiPicker(anchorEl);
    ensureEmojiUi().then((ui) => ui?.reset());
  }

  function toggleEmojiPicker() {
    if (!emojiPicker) return;
    if (!emojiPicker.hidden && emojiMode.type === 'insert') {
      hideEmojiPicker();
      return;
    }
    openEmojiPicker({ type: 'insert' });
  }

  emojiBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleEmojiPicker();
  });

  const gifBtn = qs('#chatGifBtn');
  const gifPicker = qs('#chatGifPicker');
  let gifUi = null;
  let gifLoading = null;
  let gifSending = false;

  function hideGifPicker() {
    if (!gifPicker) return;
    gifPicker.hidden = true;
    gifPicker.classList.add('hidden');
  }

  function placeGifPicker() {
    const anchor = gifBtn || qs('.chat-editor-wrap') || editor;
    const box = anchor?.getBoundingClientRect();
    if (!box || !gifPicker) return;
    const view = window.visualViewport;
    const viewTop = view ? view.offsetTop : 0;
    const viewLeft = view ? view.offsetLeft : 0;
    const viewW = view ? view.width : window.innerWidth;
    const viewH = view ? view.height : window.innerHeight;
    const width = Math.min(352, viewW - 16);
    const height = Math.min(352, Math.round(viewH * 0.52), viewH - 16);
    const left = Math.min(Math.max(viewLeft + 8, box.left), viewLeft + viewW - width - 8);
    let top = box.top - height - 8;
    if (top < viewTop + 8) top = Math.min(box.bottom + 8, viewTop + viewH - height - 8);
    gifPicker.style.width = `${width}px`;
    gifPicker.style.height = `${Math.max(160, height)}px`;
    gifPicker.style.left = `${left}px`;
    gifPicker.style.top = `${Math.max(viewTop + 8, top)}px`;
  }

  function ensureGifUi() {
    if (gifUi) return Promise.resolve(gifUi);
    if (!gifPicker) return Promise.resolve(null);
    gifLoading ||= import('../klipy-picker.js').then((mod) => {
      gifUi = mod.mountKlipyPicker(gifPicker, {
        search: (q, offset) => api(`/api/chat/klipy?q=${encodeURIComponent(q || '')}&offset=${offset || 0}`),
        onPick: (item) => {
          hideGifPicker();
          sendKlipy(item).catch((err) => setE2eStatus(err.message || 'Could not send GIF'));
        },
        onUpload: () => {
          hideGifPicker();
          const gate = canAttachFiles();
          if (!gate.ok) {
            setE2eStatus(gate.reason);
            return;
          }
          gifInput?.click();
        },
      });
      return gifUi;
    }).catch((err) => {
      gifLoading = null;
      console.debug('klipy picker load failed', err);
      return null;
    });
    return gifLoading;
  }

  function openGifPicker() {
    if (!gifPicker) return;
    hideEmojiPicker();
    if (gifPicker.parentElement !== document.body) document.body.appendChild(gifPicker);
    gifPicker.hidden = false;
    gifPicker.classList.remove('hidden');
    placeGifPicker();
    ensureGifUi().then((ui) => {
      ui?.layout?.();
      ui?.reset();
    });
  }

  async function sendKlipy(item) {
    if (!item?.id || gifSending) return;
    const enhanced = enhancedSecureView || window.AirdEnhancedSecure?.viewing();
    if (!enhanced && !activeConvId) return;
    const reply = replyToId;
    gifSending = true;
    try {
      if (enhanced) {
        await window.AirdEnhancedSecure.sendGif(item, reply ? { id: reply } : null);
      } else {
        const payload = { type: 'gif', klipy_id: item.id };
        if (reply) payload.reply_to_id = reply;
        const convId = activeConvId;
        await api(`/api/chat/conversations/${convId}/messages`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (activeConvId === convId) await openConversation(convId);
        await loadConversations();
      }
      clearReply();
      setE2eStatus('');
    } catch (err) {
      setE2eStatus(err.message || 'Could not send GIF');
    } finally {
      gifSending = false;
    }
  }

  gifBtn?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (gifPicker && !gifPicker.hidden) {
      hideGifPicker();
      return;
    }
    openGifPicker();
  });
  document.addEventListener('click', (event) => {
    if (gifPicker?.dataset.scrolled === '1') return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    if (path.includes(gifPicker) || path.includes(gifBtn)) return;
    if (event.target.closest?.('#chatGifPicker, #chatGifBtn')) return;
    hideGifPicker();
  });
  const repositionGif = () => {
    if (!gifPicker || gifPicker.hidden) return;
    placeGifPicker();
    gifUi?.layout?.();
  };
  window.addEventListener('resize', repositionGif);
  window.visualViewport?.addEventListener('resize', repositionGif);
  window.visualViewport?.addEventListener('scroll', repositionGif);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideGifPicker();
  });
  document.addEventListener('click', (e) => {
    // The picker re-renders on tab clicks, so the target may already be detached;
    // composedPath() is captured at dispatch time and still lists the original ancestors.
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (path.includes(emojiPicker) || path.includes(emojiBtn)) return;
    if (e.target.closest('#chatEmojiPicker, #chatEmojiBtn, [data-react-more]')) return;
    hideEmojiPicker();
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.chat-upload-stop')) return;
    e.preventDefault();
    stopActiveUpload();
  });

  function revokePendingPreview(item) {
    if (item?.previewUrl) {
      try { URL.revokeObjectURL(item.previewUrl); } catch { /* ignore */ }
      delete item.previewUrl;
    }
  }

  function pendingChipHtml(p) {
    const label = esc(p.path || p.name);
    const rm = esc(p.id);
    if (p.file && String(p.file.type || '').startsWith('image/')) {
      if (!p.previewUrl) p.previewUrl = URL.createObjectURL(p.file);
      return '<span class="chat-pending-chip chat-pending-chip--image">'
        + '<img class="chat-pending-thumb" src="' + esc(p.previewUrl) + '" alt="">'
        + '<span class="truncate" title="' + label + '">' + esc(p.name) + '</span>'
        + '<button type="button" data-rm="' + rm + '" aria-label="Remove ' + esc(p.name) + '">×</button></span>';
    }
    return '<span class="chat-pending-chip' + (p.isDir ? ' is-folder' : '') + '">'
      + '<span class="truncate" title="' + label + '">' + esc(p.name) + '</span>'
      + '<button type="button" data-rm="' + rm + '" aria-label="Remove ' + esc(p.name) + '">×</button></span>';
  }

  function renderPending() {
    let el = document.getElementById('chatPending');
    if (!el && editor) {
      el = document.createElement('div');
      el.id = 'chatPending';
      el.className = 'chat-pending';
      editor.before(el);
    }
    if (!el) return;
    if (!pending.length) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    el.innerHTML = pending.map((p) => pendingChipHtml(p)).join('');
    el.querySelectorAll('[data-rm]').forEach((btn) => {
      btn.addEventListener('click', handlePendingRemoveClick);
    });
  }

  function handlePendingRemoveClick(e) {
    const id = e.currentTarget.dataset.rm;
    const item = pending.find((p) => p.id === id);
    revokePendingPreview(item);
    pendingStore.remove(id);
    renderPending();
  }

  function stagePath(relativePath, opts = {}) {
    const result = pendingStore.stagePath(relativePath, opts);
    if (!result.ok) {
      setE2eStatus(result.reason);
      return;
    }
    renderPending();
  }

  function stageBlob(file) {
    const result = pendingStore.stageBlob(file);
    if (!result.ok) {
      setE2eStatus(result.reason);
      return;
    }
    renderPending();
  }

  function attachFileBlob(file) {
    stageBlob(file);
  }

  function attachUpload(input) {
    if (!input.files?.length) return;
    [...input.files].forEach((f) => stageBlob(f));
    input.value = '';
  }

  function attachFromBrowse(relativePath, isDir) {
    stagePath(relativePath, { isDir: !!isDir });
    editor?.focus();
  }

  function canAttachFiles() {
    const enhanced = !!(enhancedSecureView || window.AirdEnhancedSecure?.viewing());
    return attachAllowed({
      enhanced,
      convId: enhanced ? (window.AirdEnhancedSecure?.viewing() || '') : activeConvId,
    });
  }

  async function listDir(relPath) {
    const data = await api(filesApiUrl(relPath));
    if (!Array.isArray(data?.files)) throw new Error('Could not list files');
    return data.files;
  }

  async function bashComplete(raw) {
    const parsed = parsePathInput(raw);
    const files = await listDir(parsed.dir);
    return completePath(raw, files);
  }

  const filePicker = createBrowsePicker({
    modal: browseModal,
    list: browseList,
    pathInput: browsePathEl,
    upBtn: browseUp,
    closeBtn: browseClose,
    attachBtn: browseAttach,
    listDir,
    onAttach: attachFromBrowse,
    onError: (msg) => setE2eStatus(msg),
  });

  function caretPathToken() {
    if (!editor) return null;
    const sel = window.getSelection();
    let left = '';
    if (sel?.rangeCount && (editor === sel.anchorNode || editor.contains(sel.anchorNode))) {
      const pre = document.createRange();
      pre.selectNodeContents(editor);
      try {
        pre.setEnd(sel.anchorNode, sel.anchorOffset);
        left = pre.toString();
      } catch (err) {
        console.debug('caretPathToken range failed', err);
        left = '';
      }
    }
    if (!left) left = editor.innerText || editor.textContent || '';
    left = left.replaceAll('\u00a0', ' ').replaceAll('\r', '');
    const line = left.split('\n').pop() || '';
    const token = line.slice(Math.max(line.lastIndexOf(' '), line.lastIndexOf('\t')) + 1).trimEnd();
    if (!token) return null;
    const end = left.length - (line.length - line.trimEnd().length);
    return { token, start: end - token.length, end };
  }

  function placeEditorCaret(offset) {
    if (!editor) return;
    const sel = window.getSelection();
    if (!sel) return;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let pos = 0;
    let node = walker.nextNode();
    while (node) {
      const len = node.textContent.length;
      if (pos + len >= offset) {
        const range = document.createRange();
        range.setStart(node, Math.max(0, offset - pos));
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        return;
      }
      pos += len;
      node = walker.nextNode();
    }
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function replaceCaretToken(info, next) {
    const sel = window.getSelection();
    const node = sel?.anchorNode;
    if (node?.nodeType === Node.TEXT_NODE && editor.contains(node)) {
      const text = node.textContent || '';
      const offset = sel.anchorOffset;
      const left = text.slice(0, offset);
      const token = left.slice(Math.max(left.lastIndexOf(' '), left.lastIndexOf('\n'), left.lastIndexOf('\t')) + 1);
      if (token) {
        const start = offset - token.length;
        node.textContent = `${text.slice(0, start)}${next}${text.slice(offset)}`;
        const range = document.createRange();
        range.setStart(node, start + next.length);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        return;
      }
    }
    const raw = (editor.innerText || '').replaceAll('\u00a0', ' ');
    const start = info?.start ?? Math.max(0, raw.length - (info?.token || '').length);
    const end = info?.end ?? raw.length;
    editor.textContent = `${raw.slice(0, start)}${next}${raw.slice(end)}`;
    placeEditorCaret(start + next.length);
  }

  function hidePathSuggest() {
    pathSuggestHits = [];
    pathSuggestIdx = 0;
    const box = getPathSuggest();
    if (!box) return;
    box.hidden = true;
    box.innerHTML = '';
  }

  function preventPathHitMouseDown(e) {
    e.preventDefault();
  }

  function handlePathHitClick(e, info) {
    const btn = e.currentTarget;
    const i = Number(btn.dataset.i);
    const hit = pathSuggestHits[i];
    if (!hit) return;
    const box = getPathSuggest();
    if (hit.is_dir) {
      pathSuggestIdx = i;
      box?.querySelectorAll('.chat-path-hit').forEach((b) => {
        b.classList.toggle('is-active', Number(b.dataset.i) === i);
      });
      return;
    }
    applyPathHit(info, hit).catch((err) => alert(err.message));
  }

  function handlePathHitDblClick(e, info) {
    const hit = pathSuggestHits[Number(e.currentTarget.dataset.i)];
    if (hit?.is_dir) applyPathHit(info, hit).catch((err) => alert(err.message));
  }

  function wirePathSuggestBtn(btn, info) {
    btn.addEventListener('mousedown', preventPathHitMouseDown);
    btn.addEventListener('click', (e) => handlePathHitClick(e, info));
    btn.addEventListener('dblclick', (e) => handlePathHitDblClick(e, info));
  }

  function renderPathSuggest(info) {
    const box = getPathSuggest();
    if (!box) return;
    if (!pathSuggestHits.length) {
      box.innerHTML = '<div class="chat-path-empty">No matching files</div>';
      box.hidden = false;
      return;
    }
    box.innerHTML = pathSuggestHits.map((f, i) => {
      const label = `${f.name}${f.is_dir ? '/' : ''}`;
      const icon = f.is_dir ? '📁' : '📄';
      const on = i === pathSuggestIdx ? ' is-active' : '';
      return `<button type="button" class="chat-path-hit${on}" data-i="${i}"><span class="chat-path-hit-icon">${icon}</span><span class="truncate">${esc(label)}</span></button>`;
    }).join('');
    box.hidden = false;
    box.querySelectorAll('[data-i]').forEach((btn) => wirePathSuggestBtn(btn, info));
    box.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
  }

  async function applyPathHit(info, hit) {
    const parsed = parsePathInput(info.token);
    const dir = normalizeRel(parsed.dir);
    if (hit.is_dir) {
      replaceCaretToken(info, restyleCompleted(info.token, formatRelPath(dir, hit.name, true)));
      const next = caretPathToken();
      if (next) await updateComposerPathSuggest(next);
      return;
    }
    await stagePathHit(info, hit);
  }

  async function stagePathHit(info, hit) {
    if (!hit) return;
    const parsed = parsePathInput(info.token);
    const dir = normalizeRel(parsed.dir);
    const full = joinRel(dir, hit.name);
    stagePath(full, { isDir: !!hit.is_dir });
    replaceCaretToken(info, restyleCompleted(info.token, formatRelPath(dir, '', true)));
    const next = caretPathToken();
    if (next && looksLikePath(next.token)) await updateComposerPathSuggest(next);
    else hidePathSuggest();
    editor?.focus();
  }

  let pathSuggestTimer = null;
  async function updateComposerPathSuggest(_info) {
    clearTimeout(pathSuggestTimer);
    await new Promise((resolve) => {
      pathSuggestTimer = setTimeout(resolve, 40);
    });
    const latest = caretPathToken();
    if (!latest || !looksLikePath(latest.token)) {
      hidePathSuggest();
      return;
    }
    const result = await bashComplete(latest.token);
    pathSuggestHits = result.hits.slice(0, 24);
    pathSuggestIdx = 0;
    renderPathSuggest(latest);
  }

  async function completeComposerPath(info, shift) {
    const result = await bashComplete(info.token);
    if (!result.hits.length) {
      pathSuggestHits = [];
      pathSuggestIdx = 0;
      renderPathSuggest(info);
      return;
    }
    if (result.unique) {
      await applyPathHit(info, result.hits[0]);
      return;
    }
    const shown = restyleCompleted(info.token, result.value);
    if (sameBrowseValue(info.token, result.value)) {
      if (!pathSuggestHits.length) pathSuggestHits = result.hits.slice(0, 12);
      const delta = shift ? -1 : 1;
      pathSuggestIdx = (pathSuggestIdx + delta + pathSuggestHits.length) % pathSuggestHits.length;
      const hit = pathSuggestHits[pathSuggestIdx];
      replaceCaretToken(info, restyleCompleted(info.token, formatRelPath(result.dir, hit.name, false)));
      renderPathSuggest(caretPathToken() || info);
      return;
    }
    replaceCaretToken(info, shown);
    const next = caretPathToken();
    pathSuggestHits = result.hits.slice(0, 12);
    pathSuggestIdx = 0;
    if (next) renderPathSuggest(next);
  }

  const voiceBtn = qs('#chatVoiceBtn');
  const voiceBar = qs('#chatVoiceBar');
  const voicePreview = qs('#chatVoicePreview');
  const voiceTimer = qs('#chatVoiceTimer');
  const voiceCancel = qs('#chatVoiceCancel');
  const voiceStop = qs('#chatVoiceStop');
  const voiceDiscard = qs('#chatVoiceDiscard');
  const voicePlay = qs('#chatVoicePlay');
  const voiceSeek = qs('#chatVoiceSeek');
  const voiceAudio = qs('#chatVoiceAudio');
  const voiceSend = qs('#chatVoiceSend');
  let voicePreviewUrl = '';
  let voiceEpoch = 0;
  let voiceSamples = [];
  function voiceExtForMime(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.includes('mp4')) return 'm4a';
    if (m.includes('ogg')) return 'ogg';
    if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
    return 'webm';
  }

  function pickVoiceMime() {
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus',
    ];
    if (!globalThis.MediaRecorder?.isTypeSupported) return '';
    return candidates.find((c) => MediaRecorder.isTypeSupported(c)) || '';
  }

  function setVoiceUi(mode) {
    if (voiceBar) voiceBar.hidden = mode !== 'record';
    if (voicePreview) voicePreview.hidden = mode !== 'preview';
    if (composer) composer.classList.toggle('chat-composer--voice', mode !== 'idle');
  }

  function clearVoiceTimer() {
    if (voiceTimerId) {
      clearInterval(voiceTimerId);
      voiceTimerId = null;
    }
  }

  let voiceAudioCtx = null;
  let voiceMeterFrame = 0;
  const VOICE_BARS = 24;

  function stopVoiceMeter() {
    if (voiceMeterFrame) cancelAnimationFrame(voiceMeterFrame);
    voiceMeterFrame = 0;
    const ctx = voiceAudioCtx;
    voiceAudioCtx = null;
    ctx?.close?.().catch(() => {});
  }

  function voiceBarHost() {
    const host = qs('#chatVoiceLive');
    if (!host) return null;
    if (host.childElementCount !== VOICE_BARS) {
      host.innerHTML = Array.from({ length: VOICE_BARS }, () => '<i></i>').join('');
    }
    return host;
  }

  function resampleVoice(samples, count) {
    if (!samples.length) return Array.from({ length: count }, () => 0.28);
    const out = [];
    for (let i = 0; i < count; i += 1) {
      const from = Math.floor(i * samples.length / count);
      const to = Math.max(from + 1, Math.floor((i + 1) * samples.length / count));
      let peak = 0;
      for (let j = from; j < to; j += 1) peak = Math.max(peak, samples[j] || 0);
      out.push(Math.min(1, peak));
    }
    return out;
  }

  function paintPreviewWaves() {
    const host = qs('#chatVoicePreviewLive');
    if (!host) return;
    host.innerHTML = resampleVoice(voiceSamples, VOICE_BARS).map((level) => (
      `<i style="height:${Math.round(4 + level * 24)}px"></i>`
    )).join('');
    paintPreviewProgress();
  }

  function paintPreviewProgress() {
    const host = qs('#chatVoicePreviewLive');
    if (!host) return;
    const bars = [...host.children];
    const dur = finiteAudioDuration(voiceAudio) || Number(voiceSeek?.max) || 0;
    const ratio = dur > 0 ? Math.min(1, (voiceAudio?.currentTime || 0) / dur) : 0;
    const played = Math.round(ratio * bars.length);
    bars.forEach((bar, i) => bar.classList.toggle('is-played', i < played));
  }

  function startVoiceMeter(stream) {
    if (voiceMeterFrame) cancelAnimationFrame(voiceMeterFrame);
    voiceSamples = [];
    const host = voiceBarHost();
    const ctx = voiceAudioCtx;
    if (!host || !ctx || !stream) return;
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.55;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const bars = [...host.children];
    const draw = () => {
      if (voiceAudioCtx !== ctx) return;
      analyser.getByteTimeDomainData(data);
      const step = data.length / bars.length;
      const t = performance.now() / 180;
      let frame = 0;
      bars.forEach((bar, i) => {
        const from = Math.floor(i * step);
        const to = Math.max(from + 1, Math.floor((i + 1) * step));
        let peak = 0;
        for (let j = from; j < to; j += 1) peak = Math.max(peak, Math.abs(data[j] - 128));
        const level = Math.min(1, peak / 18);
        frame = Math.max(frame, level);
        const idle = 0.22 + 0.18 * Math.sin(t + i * 0.62);
        const mixed = Math.min(1, Math.max(level, idle * (1 - level)));
        bar.style.height = `${Math.round(4 + mixed * 24)}px`;
      });
      voiceSamples.push(frame);
      if (voiceSamples.length > 480) voiceSamples.shift();
      voiceMeterFrame = requestAnimationFrame(draw);
    };
    ctx.resume?.().catch(() => {});
    voiceMeterFrame = requestAnimationFrame(draw);
  }

  function stopVoiceTracks() {
    stopVoiceMeter();
    (voiceStream?.getTracks() || []).forEach((t) => t.stop());
    voiceStream = null;
  }

  function playableVoiceType(mime) {
    const base = String(mime || 'audio/webm').split(';')[0].trim().toLowerCase();
    if (base.startsWith('audio/')) return base;
    return 'audio/webm';
  }

  function primeVoicePreview(url) {
    if (!voiceAudio || !url) return;
    const applyDur = () => {
      if (voicePreviewUrl !== url || !voiceSeek) return;
      const dur = finiteAudioDuration(voiceAudio);
      if (dur > 0) voiceSeek.max = String(dur);
    };
    voiceAudio.onloadedmetadata = applyDur;
    voiceAudio.ondurationchange = applyDur;
    voiceAudio.src = url;
    voiceAudio.load();
  }

  function releaseVoicePreview() {
    if (voiceAudio) {
      voiceAudio.onloadedmetadata = null;
      voiceAudio.ondurationchange = null;
      voiceAudio.pause();
      voiceAudio.removeAttribute('src');
      voiceAudio.load();
    }
    if (voicePreviewUrl) {
      URL.revokeObjectURL(voicePreviewUrl);
      voicePreviewUrl = '';
    }
    if (voiceSeek) {
      voiceSeek.value = '0';
      voiceSeek.max = '0';
    }
    if (voicePlay) voicePlay.classList.remove('is-playing');
  }

  function resetVoiceCapture({ keepPreview = false } = {}) {
    clearVoiceTimer();
    if (voiceRecorder && voiceRecorder.state !== 'inactive') {
      try { voiceRecorder.stop(); } catch { /* ignore */ }
    }
    voiceRecorder = null;
    stopVoiceTracks();
    voiceChunks = [];
    if (!keepPreview) {
      voiceBlob = null;
      voiceMime = '';
      releaseVoicePreview();
      setVoiceUi('idle');
    }
  }

  function tickVoiceTimer() {
    if (!voiceTimer) return;
    voiceTimer.textContent = formatVoiceClock((Date.now() - voiceStartedAt) / 1000);
  }

  async function beginVoiceRecord() {
    const gate = canAttachFiles();
    if (!gate.ok) {
      setE2eStatus(gate.reason);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) {
      setE2eStatus('Voice recording is not supported in this browser.');
      return;
    }
    const epoch = voiceEpoch + 1;
    voiceEpoch = epoch;
    resetVoiceCapture();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      try {
        voiceAudioCtx = new AudioCtx();
        voiceAudioCtx.resume?.().catch(() => {});
      } catch {
        voiceAudioCtx = null;
      }
    }
    try {
      voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      stopVoiceMeter();
      setE2eStatus('Microphone permission is required for voice messages.');
      return;
    }
    voiceMime = pickVoiceMime();
    try {
      voiceRecorder = voiceMime
        ? new MediaRecorder(voiceStream, { mimeType: voiceMime })
        : new MediaRecorder(voiceStream);
      voiceMime = voiceRecorder.mimeType || voiceMime || 'audio/webm';
    } catch (err) {
      stopVoiceTracks();
      setE2eStatus(err.message || 'Could not start recording.');
      return;
    }
    voiceChunks = [];
    voiceRecorder.addEventListener('dataavailable', (ev) => {
      if (ev.data?.size) voiceChunks.push(ev.data);
    });
    voiceRecorder.addEventListener('stop', () => {
      if (epoch !== voiceEpoch) return;
      stopVoiceTracks();
      clearVoiceTimer();
      const blob = new Blob(voiceChunks, { type: playableVoiceType(voiceMime) });
      voiceChunks = [];
      voiceRecorder = null;
      if (!blob.size) {
        setE2eStatus('Recording was empty.');
        setVoiceUi('idle');
        return;
      }
      voiceBlob = blob;
      releaseVoicePreview();
      voicePreviewUrl = URL.createObjectURL(blob);
      const seconds = (Date.now() - voiceStartedAt) / 1000;
      const label = qs('#chatVoicePreviewLabel');
      if (label) label.textContent = formatVoiceClock(seconds);
      if (voiceSeek) {
        voiceSeek.max = String(Math.max(seconds, 0.1));
        voiceSeek.value = '0';
      }
      setVoiceUi('preview');
      paintPreviewWaves();
      primeVoicePreview(voicePreviewUrl);
    });
    voiceStartedAt = Date.now();
    if (voiceTimer) voiceTimer.textContent = '0:00';
    voiceTimerId = setInterval(tickVoiceTimer, 250);
    voiceRecorder.start();
    setVoiceUi('record');
    startVoiceMeter(voiceStream);
  }

  function stopVoiceRecord() {
    stopVoiceMeter();
    if (!voiceRecorder || voiceRecorder.state === 'inactive') return;
    try { voiceRecorder.stop(); } catch { /* ignore */ }
  }

  function cancelVoiceRecord() {
    voiceEpoch += 1;
    voiceSamples = [];
    resetVoiceCapture();
  }

  function discardVoicePreview() {
    voiceBlob = null;
    voiceMime = '';
    releaseVoicePreview();
    setVoiceUi('idle');
  }

  async function sendVoicePreview() {
    if (!voiceBlob || !activeConvId || uploading) return;
    const gate = canAttachFiles();
    if (!gate.ok) {
      setE2eStatus(gate.reason);
      return;
    }
    const mime = voiceMime || voiceBlob.type || 'audio/webm';
    const file = new File(
      [voiceBlob],
      `voice_${Date.now()}.${voiceExtForMime(mime)}`,
      { type: mime },
    );
    const reply = replyToId;
    discardVoicePreview();
    clearReply();
    const staged = [{ id: `voice:${Date.now()}`, name: file.name, file, voice: true }];
    const convId = activeConvId;
    uploading = true;
    try {
      let e2e = null;
      let mentions = [];
      try {
        const encrypted = await encryptOutgoingBody('');
        if (encrypted) {
          e2e = encrypted.e2e;
          mentions = encrypted.mentions;
        }
      } catch {
        /* caption-less attach may omit e2e like other file-only sends */
      }
      await postStagedAttachments(staged, {
        e2e,
        mentions,
        hasText: false,
        body: '',
        reply,
        convId,
      });
    } catch (err) {
      clearUploadProgress();
      if (err.stopped && staged[0]?.file) {
        voiceBlob = staged[0].file;
        voiceMime = staged[0].file.type || '';
        releaseVoicePreview();
        voicePreviewUrl = URL.createObjectURL(voiceBlob);
        setVoiceUi('preview');
        paintPreviewWaves();
        primeVoicePreview(voicePreviewUrl);
        if (reply) setReply(reply);
      }
      setE2eStatus(err.stopped ? 'Upload stopped' : (err.message || 'Could not send voice message'));
    } finally {
      uploading = false;
    }
  }

  voiceBtn?.addEventListener('click', () => {
    if (voiceBar && !voiceBar.hidden) {
      stopVoiceRecord();
      return;
    }
    if (voicePreview && !voicePreview.hidden) return;
    beginVoiceRecord().catch((err) => setE2eStatus(err.message || 'Could not record'));
  });
  voiceCancel?.addEventListener('click', cancelVoiceRecord);
  voiceStop?.addEventListener('click', stopVoiceRecord);
  voiceDiscard?.addEventListener('click', discardVoicePreview);
  voicePlay?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!voiceAudio || !voicePreviewUrl) return;
    if (!voiceAudio.paused) {
      voiceAudio.pause();
      return;
    }
    voiceAudio.play().catch((err) => {
      setE2eStatus(err?.message || 'Could not play this recording.');
    });
  });
  voiceAudio?.addEventListener('play', () => voicePlay?.classList.add('is-playing'));
  voiceAudio?.addEventListener('pause', () => voicePlay?.classList.remove('is-playing'));
  voiceAudio?.addEventListener('ended', () => {
    voicePlay?.classList.remove('is-playing');
    if (voiceSeek) voiceSeek.value = '0';
    const label = qs('#chatVoicePreviewLabel');
    if (label && voiceAudio.duration) label.textContent = formatVoiceClock(voiceAudio.duration);
    paintPreviewProgress();
  });
  voiceAudio?.addEventListener('timeupdate', () => {
    if (!voiceAudio || !voiceSeek || voiceSeek.dataset.scrubbing === '1') return;
    if (Number.isFinite(voiceAudio.duration)) voiceSeek.max = String(voiceAudio.duration);
    voiceSeek.value = String(voiceAudio.currentTime || 0);
    const label = qs('#chatVoicePreviewLabel');
    if (label) {
      const total = Number.isFinite(voiceAudio.duration) ? voiceAudio.duration : Number(voiceSeek.max) || 0;
      label.textContent = `${formatVoiceClock(voiceAudio.currentTime || 0)} / ${formatVoiceClock(total)}`;
    }
    paintPreviewProgress();
  });
  qs('#chatVoicePreviewLive')?.addEventListener('click', (event) => {
    const host = event.currentTarget;
    if (!voiceAudio || !host) return;
    const rect = host.getBoundingClientRect();
    const ratio = rect.width ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0;
    const dur = finiteAudioDuration(voiceAudio) || Number(voiceSeek?.max) || 0;
    if (!dur) return;
    try { voiceAudio.currentTime = ratio * dur; } catch { /* not seekable yet */ }
    if (voiceSeek) voiceSeek.value = String(ratio * dur);
    paintPreviewProgress();
  });
  voiceSeek?.addEventListener('pointerdown', () => { voiceSeek.dataset.scrubbing = '1'; });
  voiceSeek?.addEventListener('pointerup', () => { delete voiceSeek.dataset.scrubbing; });
  voiceSeek?.addEventListener('input', () => {
    if (!voiceAudio || voiceSeek.dataset.scrubbing !== '1') return;
    const next = Number(voiceSeek.value) || 0;
    if (voiceAudio.seekable && !voiceAudio.seekable.length) return;
    try { voiceAudio.currentTime = next; } catch { /* not seekable yet */ }
  });
  voiceSend?.addEventListener('click', () => {
    sendVoicePreview().catch((err) => setE2eStatus(err.message || 'Could not send voice message'));
  });

  fileInput?.addEventListener('change', () => attachUpload(fileInput));
  gifInput?.addEventListener('change', () => attachUpload(gifInput));
  browseBtn?.addEventListener('click', () => {
    const gate = canAttachFiles();
    if (!gate.ok) {
      setE2eStatus(gate.reason);
      return;
    }
    filePicker.open();
  });
  startBtn?.addEventListener('click', () => startConversation().catch((err) => alert(err.message)));
  newBtn?.addEventListener('click', () => setNewPanel(newPanel?.hidden !== false));
  document.querySelectorAll('.chat-new-tab').forEach((btn) => {
    btn.addEventListener('click', () => setNewMode(btn.dataset.new));
  });
  groupCreateBtn?.addEventListener('click', () => createGroup().catch((e) => alert(e.message)));
  newUserInput?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (newMode === 'group') addGroupPick(newUserInput.value);
    else startConversation().catch((err) => alert(err.message));
  });
  function pickMemberFromSearch(name) {
    addMember(activeConv(), name).catch((err) => alert(err.message));
  }

  memberUserInput?.addEventListener('input', () => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(() => {
      searchUsers(memberUserInput.value, memberSuggest, pickMemberFromSearch)
        .catch((err) => console.debug('member searchUsers failed', err));
    }, 250);
  });
  document.addEventListener('click', (event) => {
    if (event.target.closest?.('.chat-members-anchor, #chatAddMemberBtn')) return;
    closeMembersPop();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeMembersPop();
  });
  qs('#chatMemberCancel')?.addEventListener('click', () => memberModal?.close());
  qs('#chatMemberAdd')?.addEventListener('click', () => {
    const conv = activeConv();
    if (conv) addMember(conv).catch((e) => alert(e.message));
  });
  memberUserInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const conv = activeConv();
      if (conv) addMember(conv).catch((err) => alert(err.message));
    }
  });
  messagesEl?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('.chat-quote');
    if (!btn?.dataset?.jump) return;
    e.preventDefault();
    e.stopPropagation();
    void jumpTo(btn.dataset.jump);
  });
  messagesEl?.addEventListener('scroll', () => {
    if (!messagesEl) return;
    closeMessageMenus();
    stickToEnd = threadNearEnd();
    if (messagesEl.scrollTop < 64 && (!stickToEnd || threadFits())) {
      runAsync(() => loadOlderMessages(), 'loadOlderMessages');
    }
  });
  qs('#chatReplyCancel')?.addEventListener('click', clearReply);
  qs('#chatShareCancel')?.addEventListener('click', () => qs('#chatShareTargets')?.close());
  qs('#chatShareSend')?.addEventListener('click', () => {
    sendShareTargets().catch((err) => alert(err.message));
  });
  qs('#chatShareNewGroup')?.addEventListener('change', (event) => {
    const title = qs('#chatShareGroupTitle');
    if (title) title.hidden = !event.target.checked;
  });
  qs('#chatShareUser')?.addEventListener('input', () => {
    const input = qs('#chatShareUser');
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(() => {
      searchUsers(input?.value || '', qs('#chatShareSuggest'), (name) => {
        addShareUser(name);
        if (input) input.value = '';
        qs('#chatShareSuggest')?.classList.add('hidden');
      }).catch(() => {});
    }, 250);
  });
  qs('#chatForwardCancel')?.addEventListener('click', () => {
    forwardMsgIds = [];
    qs('#chatForwardModal')?.close();
  });
  qs('#chatForwardSend')?.addEventListener('click', () => sendForward().catch((e) => alert(e.message)));
  qs('#chatLightboxClose')?.addEventListener('click', () => qs('#chatLightbox')?.close());
  qs('#chatSelectCancel')?.addEventListener('click', () => setSelectMode(false));
  qs('#chatSelectForward')?.addEventListener('click', () => {
    openForward([...selectedIds]);
  });
  qs('#chatSelectDelete')?.addEventListener('click', () => {
    deleteSelectedMessages().catch((e) => alert(e.message));
  });
  messagesEl?.addEventListener('change', (e) => {
    const box = e.target?.closest?.('[data-select-id]');
    if (!box) return;
    if (!selectMode) setSelectMode(true);
    toggleSelected(box.dataset.selectId, box.checked);
  });
  messagesEl?.addEventListener('click', (e) => {
    if (e.target.closest('[data-avatar-view]')) return;
    if (!selectMode) return;
    if (e.target.closest('.chat-hover-bar, .chat-msg-select')) return;
    const row = e.target.closest('.chat-msg-row[data-msg-id]');
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    toggleSelected(row.dataset.msgId);
  }, true);
  messagesEl?.addEventListener('pointerover', (e) => {
    const row = e.target?.closest?.('.chat-msg-row');
    if (!row || (e.relatedTarget && row.contains(e.relatedTarget))) return;
    requestAnimationFrame(() => placeHoverBar(row));
  });
  document.addEventListener('pointerdown', (e) => {
    if (e.target.closest?.('.chat-hover-bar')) return;
    closeMessageMenus();
  });

  bindDropZone(qs('.chat-thread-body'), {
    canAttach: canAttachFiles,
    onFiles(files) {
      const before = pending.length;
      files.forEach((file) => attachFileBlob(file));
      if (pending.length > before) {
        setE2eStatus('');
        editor?.focus();
      }
    },
    onBlocked: setE2eStatus,
  });
  let pastedImageAt = 0;

  function markPastedImages() {
    pastedImageAt = Date.now();
  }

  function clipboardPlainText(clipboardData) {
    try {
      const text = String(clipboardData?.getData?.('text/plain') || '').trim();
      if (inlineImageSrc(text)) return '';
      if (/^(?:[a-z]:\\|file:\/\/)/i.test(text)) return '';
      return text;
    } catch {
      return '';
    }
  }

  function acceptAttachedFiles(files) {
    const gate = canAttachFiles();
    if (!gate.ok) {
      setE2eStatus(gate.reason);
      return;
    }
    let added = 0;
    files.forEach((file) => {
      if (!file) return;
      attachFileBlob(file);
      added += 1;
    });
    if (!added) return;
    setE2eStatus('');
    editor?.focus();
  }

  function editorImageSrc(img) {
    return inlineImageSrc(img.getAttribute('src')) || inlineImageSrc(img.currentSrc || img.src);
  }

  function attachEditorImages() {
    if (!editor) return;
    const imgs = [...editor.querySelectorAll('img')];
    if (!imgs.length) return;
    if (Date.now() - pastedImageAt < 800) {
      imgs.forEach((img) => {
        if (editorImageSrc(img)) img.remove();
      });
      return;
    }
    const gate = canAttachFiles();
    if (!gate.ok) {
      let removed = false;
      imgs.forEach((img) => {
        if (!editorImageSrc(img)) return;
        img.remove();
        removed = true;
      });
      if (removed) setE2eStatus(gate.reason);
      return;
    }
    const parked = [];
    const reads = [];
    imgs.forEach((img) => {
      const src = editorImageSrc(img);
      if (!src) return;
      const read = fileFromImageSrc(src);
      img.remove();
      parked.push(img);
      reads.push(read);
    });
    if (!reads.length) return;
    runAsync(async () => {
      try {
        const files = (await Promise.all(reads)).filter(Boolean);
        acceptAttachedFiles(files);
      } finally {
        parked.forEach((img) => img.removeAttribute('src'));
      }
    }, 'editor image attach');
  }

  editor?.addEventListener('beforeinput', () => {
    setTimeout(attachEditorImages, 0);
  });
  editor?.addEventListener('paste', (e) => {
    const images = clipboardImageFiles(e.clipboardData);
    if (images.length) {
      e.preventDefault();
      markPastedImages();
      acceptAttachedFiles(images);
      return;
    }
    const files = clipboardFiles(e.clipboardData);
    if (files.length) {
      e.preventDefault();
      markPastedImages();
      acceptAttachedFiles(files);
      return;
    }
    const srcs = clipboardImageSrcs(e.clipboardData);
    const plainLen = clipboardPlainText(e.clipboardData).length;
    const bitmap = clipboardOffersImage(e.clipboardData);
    if (!srcs.length && !bitmap) return;
    if (!srcs.length && plainLen > 64 && !bitmap) return;
    e.preventDefault();
    markPastedImages();
    const gate = canAttachFiles();
    if (!gate.ok) {
      setE2eStatus(gate.reason);
      return;
    }
    runAsync(async () => {
      if (srcs.length) {
        const lifted = (await Promise.all(srcs.map((src) => fileFromImageSrc(src)))).filter(Boolean);
        if (lifted.length) {
          acceptAttachedFiles(lifted);
          return;
        }
      }
      if (bitmap) {
        const lifted = await asyncClipboardImageFiles();
        if (lifted.length) acceptAttachedFiles(lifted);
      }
    }, 'paste image');
  });

  async function updateNavBadge(fallbackTotal) {
    const badges = document.querySelectorAll('.chat-nav-badge');
    if (!badges.length) return;
    if (typeof fallbackTotal === 'number') {
      badges.forEach((badge) => {
        if (fallbackTotal > 0) {
          badge.textContent = fallbackTotal > 99 ? '99+' : String(fallbackTotal);
          badge.classList.remove('hidden');
        } else badge.classList.add('hidden');
      });
      return;
    }
    try {
      const data = await api('/api/chat/unread');
      await updateNavBadge(data.total || 0);
    } catch (err) { console.debug('nav badge unread fetch failed', err); }
  }

  globalThis.__AIRD_ATTACH_BLOB__ = (name, mime, b64) => {
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      attachFileBlob(new File([bytes], name || 'sticker.png', { type: mime || 'image/png' }));
    } catch (err) {
      console.debug('sticker attach failed', err);
    }
  };

  function messageContextItems(row, segment) {
    const id = segment?.dataset?.mergedId || row?.dataset?.msgId;
    if (!id || selectMode || row?.classList.contains('chat-upload-row')) return null;
    const act = (name) => () => onMsgAction(name, id);
    const enhanced = !segment && (row?.dataset.enhanced === '1' || enhancedSecureView);
    const mine = segment ? segment.dataset.mergedMine === '1' : row?.dataset.mine === '1';
    if (enhanced) {
      const items = [{ label: 'Reply', action: act('reply') }];
      const text = (row.querySelector('.chat-msg-text, .aird-chat-bubble-body')?.innerText || '').trim();
      if (text) items.push({ label: 'Copy', action: act('copy') });
      if (mine) items.push({ label: 'Edit', action: act('edit') });
      if (row.querySelector('[data-act="resend"]')) items.push({ label: 'Retry', action: act('resend') });
      items.push({ label: 'Delete', danger: true, action: act('delete') });
      return items;
    }
    const items = [
      { label: 'Reply', action: act('reply') },
      { label: 'Copy', action: act('copy') },
      { label: 'Forward', action: act('forward') },
      { label: 'Select', action: act('select') },
      { label: 'Pin', action: act('pin') },
    ];
    if (mine) items.push({ label: 'Edit', action: act('edit') });
    items.push({ label: 'Delete', danger: true, action: act('delete') });
    return items;
  }

  function conversationContextItems(target) {
    const enhanced = target.closest?.('.chat-conv-item[data-enhanced-room]');
    if (enhanced) {
      const roomId = enhanced.dataset.enhancedRoom;
      const items = [{ label: 'Open', action: () => window.AirdEnhancedSecure?.show?.(roomId) }];
      const li = enhanced.closest('li');
      const accept = li?.querySelector('[data-enhanced-accept]');
      const decline = li?.querySelector('[data-enhanced-decline]');
      if (accept) items.push({ label: 'Accept', action: () => accept.click() });
      if (decline) items.push({ label: 'Decline', danger: true, action: () => decline.click() });
      return items;
    }
    const item = target.closest?.('.chat-conv-item[data-id]');
    if (!item) return null;
    const conv = conversations.find((c) => c.id === item.dataset.id);
    if (!conv) return null;
    const items = [{ label: 'Open', action: () => openConvFromList(conv.id) }];
    if (conv.kind === 'dm' && conv.peer_username) {
      items.push({
        label: 'Enhanced Secure Chat',
        action: () => window.AirdEnhancedSecure?.start(conv.peer_username),
      });
    }
    if (canEditGroup(conv)) {
      items.push({ label: 'Rename group', action: () => startGroupRename(conv) });
      items.push({
        label: conv.avatar_url ? 'Change group photo' : 'Add group photo',
        action: () => pickGroupPhoto(conv),
      });
    }
    if (conv.kind === 'dm') {
      items.push({
        label: 'Remove contact',
        danger: true,
        action: () => removeContact(conv).catch((err) => alert(err.message || 'Could not remove contact')),
      });
    }
    items.push({
      label: 'Delete conversation',
      danger: true,
      action: () => deleteConversation(conv).catch((err) => alert(err.message || 'Could not delete')),
    });
    return items;
  }

  globalThis.AirdContextMenu?.add((target) => {
    if (target?.closest?.('.chat-msg-select, .chat-voice-seek, [data-avatar-view]')) return null;
    const segment = target?.closest?.('.chat-msg-text--merged[data-merged-id]');
    if (segment && messagesEl?.contains(segment)) {
      const owner = findMessageRow(segment.dataset.mergedId) || segment.closest('.chat-msg-row[data-msg-id]');
      return messageContextItems(owner, segment);
    }
    const row = target?.closest?.('.chat-msg-row[data-msg-id]');
    if (row && messagesEl?.contains(row)) return messageContextItems(row);
    if (target?.closest?.('#chatConvList')) return conversationContextItems(target);
    return null;
  });

  globalThis.AirdChatPage = {
    refreshList: () => renderConvList(),
    showList: () => setMobileView('list'),
    enterEnhancedSecure() {
      enhancedSecureView = true;
      composer?.classList.remove('hidden');
      composer?.classList.add('chat-composer--enhanced');
      qs('#chatPinBar')?.setAttribute('hidden', '');
      clearReply();
      setMobileView('thread');
      setPollEnabled(false);
    },
    leaveEnhancedSecure() {
      enhancedSecureView = false;
      composer?.classList.remove('chat-composer--enhanced');
    },
    setReply,
    clearReply,
  };

  qs('#chatGroupPhoto')?.addEventListener('change', () => {
    const input = qs('#chatGroupPhoto');
    const file = input?.files?.[0];
    const id = groupPhotoConvId;
    if (input) input.value = '';
    if (!file || !id) return;
    const conv = conversations.find((c) => c.id === id);
    if (!conv) return;
    saveGroupPhoto(conv, file).catch((err) => alert(err.message || 'Could not set the group photo'));
  });

  convList?.addEventListener('click', (e) => {
    const removeBtn = e.target.closest('[data-remove-contact]');
    if (removeBtn) {
      e.preventDefault();
      e.stopPropagation();
      removeBtn.closest('details')?.removeAttribute('open');
      const conv = conversations.find((c) => c.id === removeBtn.dataset.removeContact);
      if (conv) removeContact(conv).catch((err) => alert(err.message || 'Could not remove contact'));
      return;
    }
    const renameBtn = e.target.closest('[data-rename-group]');
    if (renameBtn) {
      e.preventDefault();
      e.stopPropagation();
      renameBtn.closest('details')?.removeAttribute('open');
      const conv = conversations.find((c) => c.id === renameBtn.dataset.renameGroup);
      if (conv) startGroupRename(conv);
      return;
    }
    const photoBtn = e.target.closest('[data-group-photo]');
    if (photoBtn) {
      e.preventDefault();
      e.stopPropagation();
      photoBtn.closest('details')?.removeAttribute('open');
      const conv = conversations.find((c) => c.id === photoBtn.dataset.groupPhoto);
      if (conv) pickGroupPhoto(conv);
      return;
    }
    const deleteBtn = e.target.closest('[data-delete-conv]');
    if (deleteBtn) {
      e.preventDefault();
      e.stopPropagation();
      deleteBtn.closest('details')?.removeAttribute('open');
      const conv = conversations.find((c) => c.id === deleteBtn.dataset.deleteConv);
      if (conv) deleteConversation(conv).catch((err) => alert(err.message || 'Could not delete'));
      return;
    }
    const peerBtn = e.target.closest('[data-enhanced-peer]');
    if (peerBtn) {
      e.preventDefault();
      e.stopPropagation();
      peerBtn.closest('details')?.removeAttribute('open');
      window.AirdEnhancedSecure?.start(peerBtn.dataset.enhancedPeer);
      return;
    }
    const acceptBtn = e.target.closest('[data-enhanced-accept]');
    if (acceptBtn) {
      e.preventDefault();
      e.stopPropagation();
      Promise.resolve(window.AirdEnhancedSecure?.accept(acceptBtn.dataset.enhancedAccept))
        .catch((err) => alert(err?.message || 'Could not accept Enhanced Secure Chat'));
      return;
    }
    const declineBtn = e.target.closest('[data-enhanced-decline]');
    if (declineBtn) {
      e.preventDefault();
      e.stopPropagation();
      window.AirdEnhancedSecure?.decline(declineBtn.dataset.enhancedDecline);
      return;
    }
    const roomEl = e.target.closest('[data-enhanced-room]');
    if (roomEl) {
      e.preventDefault();
      window.AirdEnhancedSecure?.show(roomEl.dataset.enhancedRoom);
      return;
    }
    if (e.target.closest('summary, .chat-head-menu, button, a[data-enhanced-room]')) return;
    const item = e.target.closest('.chat-conv-item[data-id]');
    if (!item || !convList.contains(item)) return;
    e.preventDefault();
    openConvFromList(item.dataset.id);
  });

  async function respondRequest(action) {
    const id = activeConvId;
    if (!id) return;
    await api(`/api/chat/conversations/${id}/request`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    if (action === 'decline') {
      setActiveConvId(null);
      hideRequest();
      composer?.classList.add('hidden');
      setThreadHeader(null);
      if (messagesEl) messagesEl.innerHTML = '';
      history.replaceState(null, '', location.pathname);
      await loadConversations();
      return;
    }
    await loadConversations();
    await openConversation(id);
  }

  document.addEventListener('visibilitychange', () => {
    markLatestVisibleRead();
    if (document.visibilityState !== 'visible' || !activeConvId) return;
    repairHollowBubbles().catch((err) => { console.debug('chat hollow repair failed', err); });
    syncNewMessages().catch((err) => { console.debug('chat visibility sync failed', err); });
  });

  function boot() {
    qs('#chatRequestAccept')?.addEventListener('click', () => {
      respondRequest('accept').catch((err) => setE2eStatus(err.message || 'Could not accept'));
    });
    qs('#chatRequestDecline')?.addEventListener('click', () => {
      respondRequest('decline').catch((err) => setE2eStatus(err.message || 'Could not decline'));
    });
    globalThis.AirdFolderPicker?.init?.();
    const WS = window.AirdChatWS;
    if (WS) {
      WS.connect();
      WS.subscribe(handleWsEvent);
    }
    if (globalThis.__AIRD_CALLS_ENABLED__) {
      import('../chat-calls.js').then((m) => {
        globalThis.AirdChatCalls = m;
        m.initCalls({
          api,
          me,
          getActiveConvId: () => activeConvId,
          getActiveConv: () => activeConv(),
          getConvPeerName: (id) => {
            const conv = conversations.find((c) => c.id === id);
            return conv ? convTitle(conv) : (globalThis.AirdChatDock?.getPeerTitle?.(id) || '');
          },
          sendWs: (payload) => window.AirdChatWS?.send(payload),
          openConversation,
          mountCallChat,
          releaseCallChat,
        });
        if (activeConvId) setThreadHeader(activeConv());
      }).catch((err) => console.debug('chat calls init', err));
    }
    globalThis.__AIRD_CHAT_GOTO__ = (id) => {
      void openConversation(id);
    };
    const start = async () => {
      identityReady = (E2E && me)
        ? E2E.init(me, api).catch((err) => { console.warn('chat e2e', err); })
        : Promise.resolve();
      await loadConversations();
      const initialConv = new URLSearchParams(location.search).get('c');
      if (pendingBrowseAttachQueue.length) {
        openShareTargets(initialConv || '');
      } else if (initialConv) {
        await openConversation(initialConv);
      }
    };
    start().catch((err) => {
      if (messagesEl) messagesEl.innerHTML = `<p class="text-error">${esc(err.message)}</p>`;
    });
  }

  async function wireCollabQuick() {
    const pollBtn = qs('#chatQuickPollBtn');
    const listBtn = qs('#chatQuickListBtn');
    const meetBtn = qs('#chatQuickMeetBtn');
    if (!pollBtn && !listBtn && !meetBtn) return;
    const mod = await import('../chat-collab-quick.js');
    const run = (fn) => {
      if (!activeConvId) {
        alert('Select a conversation first.');
        return;
      }
      fn(activeConvId).then((ref) => {
        if (ref?.token) {
          editor?.focus();
          document.execCommand('insertText', false, `${ref.token} `);
        }
        return renderShelf(activeConvId, me);
      }).catch((e) => alert(e.message));
    };
    pollBtn?.addEventListener('click', () => run(mod.quickPoll));
    listBtn?.addEventListener('click', () => run(mod.quickList));
    meetBtn?.addEventListener('click', () => run(mod.quickMeet));
  }

  boot();
  wireCollabQuick().catch(() => {});
})();
