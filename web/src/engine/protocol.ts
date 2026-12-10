// What the page and the engine core say to each other. The core runs in a
// worker (or, in tests and as a fallback, on the page itself); the page calls
// CoreApi through Comlink and hears everything else as CoreEvents on one port,
// in order, so a view never arrives before the records it shows.
import type { LivePresence, LivePresenceSend, Notify } from '@contracts/wire.generated';
import type { JmapSession, UploadResult } from './jmap/types';
import type {
  ChangeOutcome,
  ChangeSpec,
  DataRecord,
  EngineErrorInfo,
  EngineStatus,
  LiveFrame,
  OutboxItem,
  QuerySpec,
  QueryView,
  Where,
} from './types';

export type CoreEvent =
  /** `rev` grows with every change (the page keeps the newest it has seen). */
  | { readonly type: 'status'; readonly status: EngineStatus; readonly rev: number }
  /** New values for records the page watches; null: gone (deleted, or hidden by a pending change). */
  | { readonly type: 'records'; readonly records: readonly (readonly [key: string, value: DataRecord | null])[] }
  | { readonly type: 'view'; readonly sub: number; readonly view: QueryView }
  /**
   * Nothing the page has open shows these records any more: it may let go of its
   * copies. The core sends a record again whenever something shows it after this.
   */
  | { readonly type: 'dropped'; readonly keys: readonly string[] }
  /** How loading watched records went. */
  | { readonly type: 'watch'; readonly sub: number; readonly status: 'loading' | 'ready' | 'error'; readonly error: EngineErrorInfo | null }
  | { readonly type: 'outbox'; readonly items: readonly OutboxItem[] }
  | { readonly type: 'change-done'; readonly id: string; readonly outcome: ChangeOutcome }
  | { readonly type: 'change-failed'; readonly id: string; readonly error: EngineErrorInfo }
  | { readonly type: 'session'; readonly session: JmapSession }
  | { readonly type: 'progress'; readonly op: string; readonly loaded: number; readonly total: number | null }
  /** Send this on the live socket. */
  | { readonly type: 'live-send'; readonly frame: LiveFrame }
  | { readonly type: 'presence'; readonly frame: LivePresence }
  | { readonly type: 'notify'; readonly frame: Notify }
  /** The XSRF token was refused: read the cookie again and call setXsrf. */
  | { readonly type: 'xsrf-needed' };

export interface InitConfig {
  /** Aird username: the cache is per person. */
  readonly user: string;
  /** Unique per tab (and per page load). */
  readonly tabId: string;
  readonly xsrf: string;
  readonly online: boolean;
  /** Where the JMAP session is. Default '/api/mail/jmap'. */
  readonly jmapSessionUrl?: string;
  /** Keep nothing on disk (tests; private windows). */
  readonly memoryOnly?: boolean;
}

export interface InitResult {
  /** Status at start (events may arrive after the reply). */
  readonly status: EngineStatus;
  readonly rev: number;
}

/**
 * What a call that can fail returns. Errors are data here: thrown errors lose
 * their fields crossing to the page.
 *
 * `events` is how many events the core had posted when it answered. Answers
 * and events cross on different ports, which may deliver in either order, so
 * the page applies that many events before it settles the call: once a change
 * is queued, the page already shows it.
 */
export type Outcome<T> =
  | { readonly ok: true; readonly value: T; readonly events?: number }
  | { readonly ok: false; readonly error: EngineErrorInfo };

/** The engine core's calls, as the page sees them. */
export interface CoreApi {
  init(config: InitConfig, events: MessagePort): Promise<Outcome<InitResult>>;
  /** Open a live query; its views come as 'view' events for `sub`. */
  openQuery(sub: number, spec: QuerySpec): void;
  /** The rows the page shows; loads what is missing. */
  showRange(sub: number, start: number, end: number): void;
  /** Ask the server again now (pull to refresh). */
  refresh(sub: number): void;
  /** Keep these records loaded and current, with at least these properties. */
  watch(sub: number, where: Where, ids: readonly string[], properties?: readonly string[]): void;
  close(sub: number): void;
  /** Queue a change; 'change-done' or 'change-failed' tells how it went. */
  change(id: string, spec: ChangeSpec): Promise<Outcome<void>>;
  undo(id: string): Promise<Outcome<void>>;
  retry(id: string): Promise<Outcome<void>>;
  discard(id: string): Promise<Outcome<void>>;
  /** Conflict: send mine anyway. */
  keepMine(id: string): Promise<Outcome<void>>;
  /** Raw JMAP calls in one request (search snippets, parsing, …). Writes belong in change(). */
  jmap(calls: readonly (readonly [method: string, args: Readonly<Record<string, unknown>>])[]): Promise<Outcome<readonly Readonly<Record<string, unknown>>[]>>;
  jmapSession(): Promise<Outcome<JmapSession>>;
  upload(op: string, accountId: string, blob: Blob): Promise<Outcome<UploadResult>>;
  download(op: string, accountId: string, blobId: string, name: string, type: string): Promise<Outcome<Blob>>;
  cancelTransfer(op: string): void;
  setXsrf(token: string): void;
  setOnline(online: boolean): void;
  /** A frame from the live socket. */
  liveFrame(frame: LiveFrame): void;
  /** The live socket (re)connected. */
  liveOpen(): void;
  liveClosed(): void;
  /** Topics this tab needs for presence ("someone is replying"). */
  presenceTopics(topics: readonly string[]): void;
  sendPresence(frame: LivePresenceSend): void;
  /** Signed in again: send what waited. */
  resume(): void;
  /** Delete this person's cache and queued changes (sign-out, app lock). */
  wipe(): Promise<Outcome<void>>;
  stop(): void;
}
