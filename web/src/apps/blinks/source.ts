// Blinks as an engine source (runs in the engine worker): one type,
// BlinkRing, in account 'me', one record per person whose ring you see (your
// own included, mine: true), id = their username. The server has one call
// (GET /api/next/blinks/rings) and a digest of it; the state this source
// gives the engine also carries each ring's own digest, so changes() can
// tell which rings changed. Live frames on topic 'blinks' say the reader's
// rings changed ({Blink: <nonce>}); the engine then asks changes().
import { EngineError } from '@engine/source';
import type { ChangesResult, GetResult, QueryResult, SourceContext, SourceDef } from '@engine/source';
import type { Http } from '@engine/source';
import type { LiveState } from '@contracts/wire.generated';
import { RING_TYPE } from './source/wire';
import type { Ring, RingRecord, RingsReply } from './source/wire';

const RINGS_URL = '/api/next/blinks/rings';
export const BLINKS_TOPIC = 'blinks';
/** One reply answers the calls the engine makes together (changes, then the query again). */
const REUSE_MS = 1500;

/** Records in strip order: your own ring first, then the others as the server sorted them. */
export function ringRecords(reply: RingsReply): RingRecord[] {
  const all: Ring[] = reply.me ? [reply.me, ...reply.rings] : [...reply.rings];
  return all.map((ring) => ({ ...ring, id: ring.username }));
}

function digest(ring: Ring): string {
  return [ring.count, ring.unseen, ring.latestAt, ring.muted ? 1 : 0, ring.views ?? '', ring.name].join('|');
}

interface Composed {
  readonly s: string;
  readonly r: Readonly<Record<string, string>>;
}

/** The engine's state for a reply: the server's digest and each ring's. */
export function composeState(reply: RingsReply): string {
  const rings: Record<string, string> = {};
  for (const record of ringRecords(reply)) rings[record.id] = digest(record);
  return JSON.stringify({ s: reply.state, r: rings } satisfies Composed);
}

function parseState(state: string): Composed | null {
  try {
    const value = JSON.parse(state) as unknown;
    if (!value || typeof value !== 'object') return null;
    const { s, r } = value as Partial<Composed>;
    if (typeof s !== 'string' || !r || typeof r !== 'object') return null;
    return { s, r };
  } catch {
    return null;
  }
}

/** What changed between two states (null: the old one can't be read). */
export function diffStates(since: string, now: string): { created: string[]; updated: string[]; destroyed: string[] } | null {
  const before = parseState(since);
  const after = parseState(now);
  if (!before || !after) return null;
  const created: string[] = [];
  const updated: string[] = [];
  for (const [id, hash] of Object.entries(after.r)) {
    if (!(id in before.r)) created.push(id);
    else if (before.r[id] !== hash) updated.push(id);
  }
  const destroyed = Object.keys(before.r).filter((id) => !(id in after.r));
  return { created, updated, destroyed };
}

const recent = new WeakMap<Http, { readonly at: number; readonly reply: Promise<RingsReply> }>();

function fetchRings(ctx: SourceContext, fresh: boolean): Promise<RingsReply> {
  const kept = recent.get(ctx.http);
  if (!fresh && kept && Date.now() - kept.at < REUSE_MS) return kept.reply;
  const reply = ctx.http.get<RingsReply>(RINGS_URL);
  recent.set(ctx.http, { at: Date.now(), reply });
  reply.catch(() => recent.delete(ctx.http));
  return reply;
}

function answer(reply: RingsReply, ids: readonly string[] | null): GetResult {
  const records = ringRecords(reply);
  const state = composeState(reply);
  if (!ids) return { list: records, notFound: [], state };
  const byId = new Map(records.map((record) => [record.id, record]));
  return {
    list: ids.flatMap((id) => {
      const record = byId.get(id);
      return record ? [record] : [];
    }),
    notFound: ids.filter((id) => !byId.has(id)),
    state,
  };
}

const source: SourceDef = {
  id: 'blinks',
  types: { [RING_TYPE]: { conflicts: 'mine' } },

  async get(ctx, request): Promise<GetResult> {
    return answer(await fetchRings(ctx, false), request.ids);
  },

  async query(ctx, request): Promise<QueryResult> {
    const reply = await fetchRings(ctx, false);
    const all = answer(reply, null);
    const page = all.list.slice(request.position, request.position + request.limit);
    return {
      ids: page.map((record) => record.id),
      position: request.position,
      total: all.list.length,
      queryState: all.state,
      // No queryChanges: the engine asks for the strip again, which costs the same.
      canCalculateChanges: false,
      ...(request.withRecords ? { records: { list: page, notFound: [], state: all.state } } : {}),
    };
  },

  async changes(ctx, request): Promise<ChangesResult> {
    const reply = await fetchRings(ctx, true);
    const now = composeState(reply);
    const diff = diffStates(request.sinceState, now);
    if (!diff) throw new EngineError({ code: 'cannot_calculate_changes', message: 'BlinkRing: unknown state.' });
    return { oldState: request.sinceState, newState: now, hasMore: false, ...diff };
  },

  topics: () => [BLINKS_TOPIC],

  fromLive(frame: LiveState) {
    if (frame.topic !== BLINKS_TOPIC) return null;
    const state = frame.changed['Blink'];
    if (typeof state !== 'string') return null;
    return { account: frame.accountId ?? 'me', changed: { [RING_TYPE]: state } };
  },
};

export default source;
