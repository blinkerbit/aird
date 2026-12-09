// Mail, calendar and contacts: the JMAP source. Every JMAP object type works
// through it ('Email', 'Mailbox', 'CalendarEvent', 'ContactCard', …); calls
// from one moment share one request through the client's batching.
import type { LiveState } from '@contracts/wire.generated';
import type { DataRecord } from '../types';
import type { ChangesResult, GetResult, QueryChangesResult, QueryResult, SetError, SetResult, SourceDef, TypeDef } from '../source-def';
import type { JmapClient } from './client';
import { containerMatches, emailMatches } from './filter';

type Args = Readonly<Record<string, unknown>>;

/** Live topic area for JMAP accounts: 'mail:<accountId>' carries every type of the account. */
export const JMAP_TOPIC_AREA = 'mail';

export const JMAP_TYPES: Readonly<Record<string, TypeDef>> = {
  // Only keywords and mailboxes change once an email exists (RFC 8621 §4.1).
  Email: { mutable: ['keywords', 'mailboxIds'], conflicts: 'mine', matches: emailMatches },
  Mailbox: { conflicts: 'mine', matches: containerMatches },
  Thread: { conflicts: 'mine' },
  Identity: { conflicts: 'ask' },
  EmailSubmission: { conflicts: 'mine' },
  VacationResponse: { conflicts: 'ask' },
  SieveScript: { conflicts: 'ask' },
  Calendar: { conflicts: 'mine', matches: containerMatches },
  CalendarEvent: { conflicts: 'ask' },
  AddressBook: { conflicts: 'mine', matches: containerMatches },
  ContactCard: { conflicts: 'ask' },
};

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const objectOf = <T>(value: unknown): Readonly<Record<string, T>> => (value && typeof value === 'object' ? (value as Record<string, T>) : {});
const stateOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function getResult(args: Args): GetResult {
  return { list: (args.list as DataRecord[] | undefined) ?? [], notFound: strings(args.notFound), state: stateOf(args.state) };
}

export function createJmapSource(client: JmapClient): SourceDef {
  return {
    id: 'jmap',
    types: JMAP_TYPES,

    async get(_ctx, { account, type, ids, properties }) {
      return getResult(await client.call(`${type}/get`, { accountId: account, ids: [...ids], properties: properties ? [...properties] : null }));
    },

    async query(_ctx, request): Promise<QueryResult> {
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
      const result = await client.call(`${type}/changes`, { accountId: account, sinceState, maxChanges: maxChanges ?? null });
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
