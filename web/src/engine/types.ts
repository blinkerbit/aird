// Types shared by the engine's parts and its users. Sections import them from
// '@engine' (page code) or '@engine/source' (data sources); nothing else here is
// public.
//
// One shape for every kind of data: a record lives in a source (JMAP for mail,
// calendar and contacts; a section's own Aird API for the rest), in an account,
// under a type, by id. Every source answers get, query and set the same way, and
// most can say what changed since a state, so the cache stays fresh and offline
// changes replay later.

/** Where records live. */
export interface Where {
  /** 'jmap' for mail, calendar and contacts; a section id for Aird's own data. */
  readonly source: string;
  /** A JMAP accountId, or the source's own account name ('me' when there is one). */
  readonly account: string;
  /** Object type: 'Email', 'Mailbox', 'CalendarEvent', 'ContactCard', 'Poll', … */
  readonly type: string;
}

/** A stored object. Ids are strings everywhere. */
export type DataRecord = { readonly id: string } & Readonly<Record<string, unknown>>;

/** JMAP-shaped sort comparator; Aird sources read the same fields. */
export interface Comparator {
  readonly property: string;
  readonly isAscending?: boolean;
  readonly collation?: string;
  readonly keyword?: string;
}

/** A live, cached query. */
export interface QuerySpec extends Where {
  /** Source-specific filter (a JMAP FilterOperator or FilterCondition for 'jmap'). */
  readonly filter?: unknown;
  readonly sort?: readonly Comparator[];
  /** More query arguments the source understands, such as { collapseThreads: true }. */
  readonly args?: Readonly<Record<string, unknown>>;
  /** Properties each row needs. Absent: the source's default set. */
  readonly properties?: readonly string[];
  /** Rows loaded at first and per page. Default 50. */
  readonly pageSize?: number;
}

export type EngineErrorCode =
  | 'offline'
  | 'aborted'
  | 'timeout'
  | 'auth_expired'
  | 'xsrf_stale'
  | 'rate_limited'
  | 'conflict'
  | 'not_found'
  | 'forbidden'
  | 'too_large'
  | 'bad_request'
  | 'unavailable'
  | 'disabled'
  | 'internal'
  /** The mail gateway refused (see `gateway`). */
  | 'gateway'
  /** A JMAP method or request error (see `jmapType`). */
  | 'jmap'
  /** The source can't say what changed since that state: reload instead. */
  | 'cannot_calculate_changes'
  /** Something was stored or sent that the engine can't read. */
  | 'invalid';

/** An error as it crosses from the engine to the page (plain data). */
export interface EngineErrorInfo {
  readonly code: EngineErrorCode;
  readonly message: string;
  readonly status?: number;
  /** Seconds to wait before trying again (rate limits). */
  readonly retryAfter?: number;
  /** GatewayError type, such as 'urn:aird:gateway:forbiddenMethod'. */
  readonly gateway?: string;
  /** JMAP error type, such as 'notFound', 'overQuota' or 'invalidPatch'. */
  readonly jmapType?: string;
  /** The server's own `error` code from a JSON error body, such as 'stale_epoch'. */
  readonly reason?: string;
  /** Errors per item for partly failed changes: id or creation id to its error. */
  readonly items?: Readonly<Record<string, { readonly type: string; readonly description?: string }>>;
}

/** What a query shows right now. */
export interface QueryView {
  /** Ids in order. `undefined` marks positions not loaded yet. */
  readonly ids: readonly (string | undefined)[];
  /** All matches on the server, or null when unknown. */
  readonly total: number | null;
  readonly status: 'loading' | 'ready' | 'error';
  /** Cached results the server hasn't confirmed yet (just opened, or offline). */
  readonly stale: boolean;
  readonly error: EngineErrorInfo | null;
  /** Records created here and not yet confirmed by the server, newest last. */
  readonly pending: readonly DataRecord[];
}

/** One change: JMAP /set semantics for every source. */
export interface ChangeSpec extends Where {
  /** Creation id to the new object. */
  readonly create?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Record id to a JMAP PatchObject: { 'keywords/$seen': true, 'mailboxIds/x': null }. */
  readonly update?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly destroy?: readonly string[];
  /** More /set arguments the source understands. */
  readonly args?: Readonly<Record<string, unknown>>;
  /** Wait this long before sending, so Undo cancels it outright (undo send). */
  readonly holdMs?: number;
  /** Already translated, for the waiting and failed lists ("Archive 3 conversations"). */
  readonly label?: string;
}

/** A change the server accepted. */
export interface ChangeOutcome {
  /** Creation id to the server's id. */
  readonly created: Readonly<Record<string, string>>;
}

export type OutboxStatus = 'pending' | 'sending' | 'failed' | 'conflict';

/** A waiting, failed or conflicting change, for the shell's lists. */
export interface OutboxItem extends Where {
  readonly id: string;
  readonly label: string | null;
  readonly status: OutboxStatus;
  readonly createdAt: number;
  readonly error: EngineErrorInfo | null;
  /** For conflicts: the ids someone else changed meanwhile. */
  readonly conflictIds: readonly string[];
}

export interface EngineStatus {
  /** The engine has opened its cache and can answer. */
  readonly ready: boolean;
  readonly online: boolean;
  /** 'expired': signed out; changes wait until the person signs in again. */
  readonly auth: 'ok' | 'expired';
  /** This tab keeps the cache fresh for every tab. */
  readonly leader: boolean;
  /** 'memory': no IndexedDB (or it is full); nothing survives closing the tab. */
  readonly storage: 'idb' | 'memory';
  /** Live updates are connected. */
  readonly live: boolean;
  readonly pending: number;
  readonly failed: number;
  readonly conflicts: number;
}

/** A frame for /ws/chat, or one received from it. */
export type LiveFrame = Readonly<Record<string, unknown>> & { readonly type: string };

/** How the engine reaches the live socket (owned by the page's chat-ws.js). */
export interface LiveTransport {
  /** False when the frame couldn't be sent (socket closed). */
  send(frame: LiveFrame): boolean;
  isOpen(): boolean;
  onFrame(listener: (frame: LiveFrame) => void): () => void;
  /** Called on every (re)connect: subscriptions must be sent again. */
  onOpen(listener: () => void): () => void;
  onClose?(listener: () => void): () => void;
}
