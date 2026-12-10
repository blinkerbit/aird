// Mail, calendar and contacts: the JMAP source. Every JMAP object type works
// through it ('Email', 'Mailbox', 'CalendarEvent', 'ContactCard', …); calls
// from one moment share one request through the client's batching.
//
// Small types (calendars, address books, identities, …) are listed whole with
// /get ids:null, in one call: useQuery({ source: 'jmap', account, type:
// 'Calendar' }) works like any list, filtered and sorted here, and is listed
// again whenever the type's state moves on. Types without /changes are
// reloaded instead of patched.
import type { LiveState } from '@contracts/wire.generated';
import { EngineError } from '../errors';
import type { Comparator, DataRecord } from '../types';
import type { ChangesResult, GetResult, QueryChangesResult, QueryRequest, QueryResult, SetError, SetResult, SourceDef, TypeDef } from '../source-def';
import type { JmapClient } from './client';
import { containerMatches, emailMatches, fieldMatches } from './filter';

type Args = Readonly<Record<string, unknown>>;

/** Live topic area for JMAP accounts: 'mail:<accountId>' carries every type of the account. */
export const JMAP_TOPIC_AREA = 'mail';

export const JMAP_TYPES: Readonly<Record<string, TypeDef>> = {
  // Only keywords and mailboxes change once an email exists (RFC 8621 §4.1).
  Email: { mutable: ['keywords', 'mailboxIds'], conflicts: 'mine', matches: emailMatches },
  Mailbox: { conflicts: 'mine', matches: containerMatches },
  Thread: { conflicts: 'mine' },
  Identity: { conflicts: 'ask', matches: fieldMatches },
  EmailSubmission: { conflicts: 'mine' },
  VacationResponse: { conflicts: 'ask', matches: fieldMatches },
  SieveScript: { conflicts: 'ask' },
  Calendar: { conflicts: 'mine', matches: fieldMatches },
  CalendarEvent: { conflicts: 'ask' },
  AddressBook: { conflicts: 'mine', matches: fieldMatches },
  ContactCard: { conflicts: 'ask' },
  ParticipantIdentity: { conflicts: 'ask', matches: fieldMatches },
};

/**
 * Types listed with /get ids:null rather than /query. Few records each.
 * Identity, VacationResponse and ParticipantIdentity have no /query; the JMAP
 * calendars and contacts specs define none for Calendar and AddressBook either,
 * and the gateway doesn't forward the ones Stalwart 1.2.2 has. Thread is read
 * by id only.
 */
export const LISTED_BY_GET: ReadonlySet<string> = new Set(['Identity', 'VacationResponse', 'Calendar', 'AddressBook', 'ParticipantIdentity']);

/** Types without /changes (checked on Stalwart 1.2.2): a state change reloads what is held. */
export const WITHOUT_CHANGES: ReadonlySet<string> = new Set(['VacationResponse', 'SieveScript']);

const cannotCalculate = (type: string) => new EngineError({ code: 'cannot_calculate_changes', jmapType: 'cannotCalculateChanges', message: `${type}/changes isn't available.` });

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const objectOf = <T>(value: unknown): Readonly<Record<string, T>> => (value && typeof value === 'object' ? (value as Record<string, T>) : {});
const stateOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function getResult(args: Args): GetResult {
  return { list: (args.list as DataRecord[] | undefined) ?? [], notFound: strings(args.notFound), state: stateOf(args.state) };
}

/** Missing values sort last; numbers and booleans by value; the rest as text. */
function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return textOf(a).localeCompare(textOf(b));
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''));

function byComparators(sort: readonly Comparator[]) {
  return (a: DataRecord, b: DataRecord): number => {
    for (const comparator of sort) {
      const order = compareValues(a[comparator.property], b[comparator.property]);
      if (order !== 0) return comparator.isAscending === false ? -order : order;
    }
    return 0;
  };
}

/** A type listed whole: every record, filtered ({ property: value } pairs) and sorted here. */
async function listByGet(client: JmapClient, request: QueryRequest): Promise<QueryResult> {
  const filter = request.filter;
  if (fieldMatches({}, filter) === undefined) {
    throw new EngineError({ code: 'bad_request', message: `${request.type} lists filter by { property: value } pairs only.` });
  }
  // Also fetch what the filter and sort read.
  const wanted = request.properties && [
    ...new Set(['id', ...request.properties, ...Object.keys(filter ?? {}), ...(request.sort ?? []).map((comparator) => comparator.property)]),
  ];
  const got = getResult(await client.call(`${request.type}/get`, { accountId: request.account, ids: null, properties: wanted ?? null }));
  const kept = got.list.filter((record) => fieldMatches(record, filter) === true);
  const ids = (request.sort?.length ? [...kept].sort(byComparators(request.sort)) : kept).map((record) => String(record.id));
  return {
    ids: ids.slice(request.position, request.position + request.limit),
    position: request.position,
    total: ids.length,
    // The type's state: when it moves on, the list is asked again (no queryChanges).
    queryState: got.state,
    canCalculateChanges: false,
    records: got,
  };
}

export function createJmapSource(client: JmapClient): SourceDef {
  return {
    id: 'jmap',
    types: JMAP_TYPES,

    async get(_ctx, { account, type, ids, properties }) {
      return getResult(await client.call(`${type}/get`, { accountId: account, ids: [...ids], properties: properties ? [...properties] : null }));
    },

    async query(_ctx, request): Promise<QueryResult> {
      if (LISTED_BY_GET.has(request.type)) return listByGet(client, request);
      const batch = client.batch();
      const query = batch.call(`${request.type}/query`, {
        accountId: request.account,
        filter: request.filter ?? null,
        sort: request.sort ? [...request.sort] : null,
        position: request.position,
        limit: request.limit,
        calculateTotal: true,
        ...request.args,
      });
      const get = request.withRecords
        ? batch.call(`${request.type}/get`, {
            accountId: request.account,
            '#ids': query.ref('/ids'),
            properties: request.properties ? [...request.properties] : null,
          })
        : null;
      const [result, records] = await Promise.all([query, get]);
      return {
        ids: strings(result.ids),
        position: typeof result.position === 'number' ? result.position : request.position,
        total: typeof result.total === 'number' ? result.total : null,
        queryState: stateOf(result.queryState),
        canCalculateChanges: result.canCalculateChanges === true,
        ...(records ? { records: getResult(records) } : {}),
      };
    },

    async queryChanges(_ctx, request): Promise<QueryChangesResult> {
      const result = await client.call(`${request.type}/queryChanges`, {
        accountId: request.account,
        filter: request.filter ?? null,
        sort: request.sort ? [...request.sort] : null,
        sinceQueryState: request.sinceQueryState,
        upToId: request.upToId ?? null,
        maxChanges: request.maxChanges ?? null,
        calculateTotal: true,
        ...(request.args?.collapseThreads === undefined ? {} : { collapseThreads: request.args.collapseThreads }),
      });
      const added = Array.isArray(result.added) ? (result.added as { id: string; index: number }[]) : [];
      return {
        newQueryState: stateOf(result.newQueryState) ?? '',
        total: typeof result.total === 'number' ? result.total : null,
        removed: strings(result.removed),
        added: added.filter((item) => typeof item?.id === 'string' && typeof item.index === 'number'),
      };
    },

    async changes(_ctx, { account, type, sinceState, maxChanges }): Promise<ChangesResult> {
      if (WITHOUT_CHANGES.has(type)) throw cannotCalculate(type);
      let result: Args;
      try {
        result = await client.call(`${type}/changes`, { accountId: account, sinceState, maxChanges: maxChanges ?? null });
      } catch (error) {
        // Another server without this /changes: reload rather than fail.
        throw EngineError.from(error).jmapType === 'unknownMethod' ? cannotCalculate(type) : error;
      }
      return {
        oldState: stateOf(result.oldState) ?? sinceState,
        newState: stateOf(result.newState) ?? sinceState,
        hasMore: result.hasMoreChanges === true,
        created: strings(result.created),
        updated: strings(result.updated),
        destroyed: strings(result.destroyed),
      };
    },

    async set(_ctx, { account, type, create, update, destroy, args }): Promise<SetResult> {
      const result = await client.call(`${type}/set`, {
        accountId: account,
        create: create ?? null,
        update: update ?? null,
        destroy: destroy ? [...destroy] : null,
        ...args,
      });
      return {
        oldState: stateOf(result.oldState),
        newState: stateOf(result.newState),
        created: objectOf<Args>(result.created),
        updated: objectOf<Args | null>(result.updated),
        destroyed: strings(result.destroyed),
        notCreated: objectOf<SetError>(result.notCreated),
        notUpdated: objectOf<SetError>(result.notUpdated),
        notDestroyed: objectOf<SetError>(result.notDestroyed),
      };
    },

    topics: (account) => [`${JMAP_TOPIC_AREA}:${account}`],

    fromLive(frame: LiveState) {
      if (!frame.topic.startsWith(`${JMAP_TOPIC_AREA}:`)) return null;
      const account = frame.accountId ?? frame.topic.slice(JMAP_TOPIC_AREA.length + 1);
      const changed: Record<string, string> = {};
      for (const [type, state] of Object.entries(frame.changed)) if (typeof state === 'string') changed[type] = state;
      return { account, changed };
    },
  };
}
