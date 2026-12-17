// Secure Chat ("Enhanced Secure Chat"), kept as it is in
// aird/static/js/chat-secret.js: ephemeral P-256 keys signed by each person's
// identity key, HKDF 'aird-enhanced-secure-chat-v1', AES-GCM, enhanced_* frames
// with device_id/session_id, held text, chunked files, the direct peer link,
// and keys and messages in this tab's sessionStorage only.
//
// The engine paints the old page's DOM by id; the new UI never uses those ids,
// so it reads the engine through additive hooks instead: snapshot()/room(),
// edit()/remove() without contentEditable or confirm(), and a window
// 'aird:enhanced' event when a room, the status line or typing changes.
import { readRaw } from '@lib/storage';
import { chatSocket } from './socket';

export interface SecureGif {
  readonly i: string;
  readonly u: string;
  readonly w: number;
  readonly h: number;
  readonly p: string;
  readonly n: string;
}

export interface SecureAttachment {
  readonly name: string;
  readonly mime: string;
  /** A blob: URL once the file is here. */
  readonly url: string;
  readonly pending: boolean;
  readonly parts: number;
  readonly got: number;
  /** Transfer id, for resume(). */
  readonly bid: string;
}


export interface SecureMessage {
  readonly id: string;
  readonly mine: boolean;
  /** Text, possibly with the chat's few tags (strong, em, a, code, br). */
  readonly text: string;
  readonly gif: SecureGif | null;
  readonly at: number;
  /** '' | 'sending' | 'sent' | 'delivered' | 'decrypted' | 'seen' | 'failed'. */
  readonly status: string;
  /** Still sending after 8 s: offer Retry. */
  readonly stuck: boolean;
  /** When a pending send turns stuck (0 when it can't). */
  readonly stuckAt: number;
  readonly replyId: string;
  readonly quote: string;
  readonly edited: boolean;
  readonly reactions: readonly { readonly emoji: string; readonly user: string }[];
  readonly attachments: readonly SecureAttachment[];
}

export interface SecureRoom {
  readonly roomId: string;
  readonly peer: string;
  /** Keys agreed: both tabs are in. */
  readonly open: boolean;
  /** They invited me and I haven't answered. */
  readonly requested: boolean;
  readonly unread: number;
  /** A direct WebRTC link carries the frames (else the encrypted relay). */
  readonly rtcLink: boolean;
  readonly messages: readonly SecureMessage[];
}

export interface SecureSnapshot {
  readonly viewing: string | null;
  readonly rooms: readonly SecureRoom[];
}

export type SecureEvent =
  | { readonly kind: 'room'; readonly roomId: string }
  | {
      readonly kind: 'ended';
      readonly roomId: string;
      readonly peer: string;
      /** closed | declined | offline | replaced | gone (the server no longer has it). */
      readonly reason: string;
      /** Who ended it ('' when nobody knows). */
      readonly by: string;
      /** For offline: how long they were away. */
      readonly minutes: number;
      /** The room was on screen. */
      readonly viewing: boolean;
    }
  /** The server sent every invite waiting for this tab. */
  | { readonly kind: 'invites' }
  | { readonly kind: 'status'; readonly text: string }
  | { readonly kind: 'typing'; readonly roomId: string; readonly from: string }
  | { readonly kind: 'list' };

export interface SecureReply {
  readonly id: string;
  readonly quote?: string;
}

interface Engine {
  snapshot(): SecureSnapshot;
  room(roomId: string): SecureRoom | null;
  receiptLabel(status: string): string;
  edit(id: string, html: string): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  start(peer: string): Promise<void>;
  end(roomId?: string): void;
  accept(roomId: string): Promise<void>;
  decline(roomId: string): void;
  show(roomId: string): void;
  closeView(): void;
  viewing(): string | null;
  sessionId(): string;
  deviceId(): string;
  sendMessage(input: { text?: string; files?: File[]; reply?: SecureReply | null }): Promise<void>;
  sendGif(item: Readonly<Record<string, unknown>>, reply?: SecureReply | null): Promise<void>;
  resumeBundle(bid: string): Promise<void>;
  react(id: string, emoji: string): Promise<void>;
  onAction(action: 'reply' | 'copy' | 'edit' | 'resend' | 'delete', id: string): Promise<void>;
}

/** What the engine asks of the page (globalThis.AirdChatPage in the old UI). */
export interface SecurePageHooks {
  showList(): void;
  enterEnhancedSecure(): void;
  leaveEnhancedSecure(): void;
  setReply(id: string, quote: string): void;
  clearReply(): void;
}

const STORE = 'aird-enhanced-secure-v2';
const listeners = new Set<(event: SecureEvent) => void>();
let pageHooks: Partial<SecurePageHooks> = {};
let loading: Promise<Engine | null> | null = null;
let failHandler: ((text: string) => boolean) | null = null;

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function found(): Engine | null {
  const engine = (globalThis as { AirdEnhancedSecure?: Partial<Engine> }).AirdEnhancedSecure;
  return engine && typeof engine.snapshot === 'function' ? (engine as Engine) : null;
}

function emit(event: SecureEvent): void {
  for (const listener of listeners) listener(event);
}

function isEvent(value: unknown): value is SecureEvent {
  return typeof value === 'object' && value !== null && typeof (value as { kind?: unknown }).kind === 'string';
}

function installPage(): void {
  const page = {
    refreshList: () => emit({ kind: 'list' }),
    showList: () => pageHooks.showList?.(),
    enterEnhancedSecure: () => pageHooks.enterEnhancedSecure?.(),
    leaveEnhancedSecure: () => pageHooks.leaveEnhancedSecure?.(),
    setReply: (id: unknown, quote: unknown) => pageHooks.setReply?.(text(id), text(quote)),
    clearReply: () => pageHooks.clearReply?.(),
  };
  const holder = globalThis as { AirdChatPage?: Record<string, unknown> };
  holder.AirdChatPage = { ...holder.AirdChatPage, ...page };
  (globalThis as { __AIRD_ENHANCED_FAIL__?: (text: string) => boolean }).__AIRD_ENHANCED_FAIL__ = (text) =>
    failHandler ? failHandler(text) : false;
  globalThis.addEventListener('aird:enhanced', (event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (isEvent(detail)) emit(detail);
  });
}

/**
 * Load the engine once per page. It rejoins this tab's rooms and keeps them
 * while the person moves between sections; it needs chat-ws.js and chat
 * encryption on the page.
 */
export function loadSecure(): Promise<Engine | null> {
  loading ??= (async () => {
    installPage();
    await import('./e2e');
    await import('@legacy/chat-secret.js');
    return found();
  })();
  return loading;
}

/** The engine, once loaded. */
export function secureEngine(): Engine | null {
  return found();
}

/** Whether this tab already holds Secure Chat rooms (load the engine early to keep them). */
export function hasSecureRooms(): boolean {
  const raw = readRaw(STORE, 'session');
  return raw !== null && raw !== '[]' && raw !== '';
}

export function secureSnapshot(): SecureSnapshot {
  return found()?.snapshot() ?? { viewing: null, rooms: [] };
}

/** Room, status, typing and list changes. */
export function onSecure(listener: (event: SecureEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The screen's answers to the engine's page calls; returns a function that removes them. */
export function setSecurePage(hooks: Partial<SecurePageHooks>): () => void {
  pageHooks = hooks;
  return () => {
    if (pageHooks === hooks) pageHooks = {};
  };
}

/** Show engine failures in the UI instead of alert(); return true when shown. */
export function setSecureFailHandler(handler: ((text: string) => boolean) | null): void {
  failHandler = handler;
}

/** "Typing…" for the room I'm viewing (sent as the old page does). */
export function sendSecureTyping(roomId: string): void {
  if (roomId) chatSocket().send({ type: 'enhanced_typing', room_id: roomId });
}
