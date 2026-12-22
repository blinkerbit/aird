// Lists as an engine source (runs in the engine worker). Three types:
//   List and ListGroup in account 'me' (the reader's index),
//   ListItem in the account named by a list id (that list's outline).
// The server (aird/next/lists) keeps snapshots behind its states, so changes
// and queryChanges work whoever changed a list; an unknown state makes the
// engine reload that one type. Live frames on topic 'lists' say which list
// (accountId) changed and its new ListItem state. The account '~unread' holds
// no records: watching it (AlwaysOn.tsx) makes the engine follow
// 'notifications', whose ListUnread frames the page listens to for the unseen
// counts (data/live.ts); the engine itself has nothing to sync there. So does
// '~planner:<username>' (Planner: My tasks), for topic 'planner:<username>',
// whose frames say which tasks changed; My tasks fetches them again.
import { EngineError } from '@engine/source';
import type {
  ChangesResult,
  GetResult,
  QueryChangesResult,
  QueryResult,
  SetResult,
  SourceDef,
} from '@engine/source';
import type { LiveState } from '@contracts/wire.generated';

const BASE = '/api/next/lists';
export const LISTS_TOPIC = 'lists';
const NOTIFICATIONS_TOPIC = 'notifications';
/** Not a list (list ids have no '~'): the account whose only use is following the unseen counts' topic. */
const UNREAD_ACCOUNT = '~unread';
/** My tasks' account: '~planner:<username>' follows topic 'planner:<username>'. */
export const PLANNER_ACCOUNT = '~planner:';
const TYPES: ReadonlySet<string> = new Set(['List', 'ListGroup', 'ListItem']);

interface ChangesReply {
  readonly cannotCalculateChanges?: boolean;
  readonly oldState?: string;
  readonly newState: string;
  readonly hasMoreChanges?: boolean;
  readonly created?: readonly string[];
  readonly updated?: readonly string[];
  readonly destroyed?: readonly string[];
}

interface QueryChangesReply {
  readonly cannotCalculateChanges?: boolean;
  readonly newQueryState: string;
  readonly total?: number;
  readonly removed?: readonly string[];
  readonly added?: readonly { readonly id: string; readonly index: number }[];
}

function cannotCalculate(type: string): EngineError {
  return new EngineError({ code: 'cannot_calculate_changes', message: `${type}: changes are too old to replay.` });
}

const source: SourceDef = {
  id: 'lists',
  types: {
    List: {},
    ListGroup: {},
    // The server decides per field: the newest edit wins (see aird/next/lists/store.py).
    ListItem: { conflicts: 'mine' },
  },

  async get(ctx, request): Promise<GetResult> {
    const reply = await ctx.http.post<GetResult>(`${BASE}/get`, {
      type: request.type,
      account: request.account,
      ids: request.ids,
      properties: request.properties,
    });
    return { list: reply.list, notFound: reply.notFound, state: reply.state };
  },

  async query(ctx, request): Promise<QueryResult> {
    return ctx.http.post<QueryResult>(`${BASE}/query`, {
      type: request.type,
      account: request.account,
      position: request.position,
      limit: request.limit,
      withRecords: request.withRecords,
      properties: request.properties,
    });
  },

  async changes(ctx, request): Promise<ChangesResult> {
    const reply = await ctx.http.post<ChangesReply>(`${BASE}/changes`, {
      type: request.type,
      account: request.account,
      sinceState: request.sinceState,
    });
    if (reply.cannotCalculateChanges) throw cannotCalculate(request.type);
    return {
      oldState: reply.oldState ?? request.sinceState,
      newState: reply.newState,
      hasMore: Boolean(reply.hasMoreChanges),
      created: reply.created ?? [],
      updated: reply.updated ?? [],
      destroyed: reply.destroyed ?? [],
    };
  },

  async queryChanges(ctx, request): Promise<QueryChangesResult> {
    const reply = await ctx.http.post<QueryChangesReply>(`${BASE}/queryChanges`, {
      type: request.type,
      account: request.account,
      sinceQueryState: request.sinceQueryState,
    });
    if (reply.cannotCalculateChanges) throw cannotCalculate(request.type);
    return { newQueryState: reply.newQueryState, total: reply.total ?? null, removed: reply.removed ?? [], added: reply.added ?? [] };
  },

  async set(ctx, request): Promise<SetResult> {
    // sentAt lets the server turn edit times (this device's clock) into its own.
    return ctx.http.post<SetResult>(`${BASE}/set`, {
      type: request.type,
      account: request.account,
      create: request.create,
      update: request.update,
      destroy: request.destroy,
      sentAt: Date.now(),
    });
  },

  topics: (account) => {
    if (account === UNREAD_ACCOUNT) return [NOTIFICATIONS_TOPIC];
    if (account.startsWith(PLANNER_ACCOUNT)) return [`planner:${account.slice(PLANNER_ACCOUNT.length)}`];
    return [LISTS_TOPIC];
  },

  fromLive(frame: LiveState) {
    if (frame.topic !== LISTS_TOPIC || !frame.accountId) return null;
    const changed: Record<string, string> = {};
    // Other keys on the topic ({comments: <itemId>}) are for the page (data/comments.ts), not records.
    for (const [type, state] of Object.entries(frame.changed)) if (TYPES.has(type) && typeof state === 'string') changed[type] = state;
    return { account: frame.accountId, changed };
  },
};

export default source;
