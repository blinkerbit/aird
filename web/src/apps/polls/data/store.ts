// Polls on the page: the reader's polls, one poll, and the changes the screen
// makes. Everything goes through the engine (../source.ts), so a vote shows at
// once, survives a reload and is sent when the device is back online.
//
// End-to-end polls (record `e2e`, only with the e2ee flag): records are shown
// opened (../e2ee/view.ts); the question and labels are sealed before they
// reach the engine (../e2ee/write.ts). A new private poll is end-to-end when
// this device has keys.
import { useEffect } from 'preact/hooks';
import { getEngine, isEngineError, useQuery, useRecord } from '@engine';
import type { ChangeHandle, DataRecord, Where } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { e2eeFlag } from '../e2ee/sealed';
import { openPoll, unindexPoll } from '../e2ee/view';
import { deferred, inOrder, NoKeys, sealedCreate, sealPoll, startsSealed } from '../e2ee/write';
import type { PollKind, PollRecord } from './model';
import { ME, SOURCE, toPoll } from './model';

export const pollsWhere: Where = { source: SOURCE, account: ME, type: 'Poll' };

export interface PollsState {
  readonly polls: readonly PollRecord[];
  /** Questions of polls created here that the server hasn't confirmed yet. */
  readonly pending: readonly string[];
  readonly status: 'loading' | 'ready' | 'error';
  readonly stale: boolean;
  readonly refresh: () => void;
}

export function usePolls(): PollsState {
  const query = useQuery({ ...pollsWhere, pageSize: 500 });
  const loaded = query.ids.length;
  // Polls are few enough to hold whole: load every row.
  useEffect(() => {
    if (query.total !== null && (loaded < query.total || query.ids.includes(undefined))) query.show(0, query.total);
  }, [query.total, loaded]);
  const engine = getEngine();
  const polls: PollRecord[] = [];
  for (const id of query.ids) {
    const raw = id ? engine.record<DataRecord>(pollsWhere, id).value : null;
    if (raw) polls.push(toPoll(openPoll(raw)));
  }
  return {
    polls,
    pending: query.pending.map((raw) => (typeof raw['question'] === 'string' ? raw['question'] : '')),
    status: query.status,
    stale: query.stale,
    refresh: () => query.refresh(),
  };
}

/** One poll: undefined while unknown, null once gone (or never shown to the reader). */
export function usePollRecord(id: string | null): PollRecord | null | undefined {
  if (!id) return null;
  const raw = getEngine().record<DataRecord>(pollsWhere, id).value;
  return raw ? toPoll(openPoll(raw)) : raw;
}

/** One poll, fetched if no list has it yet (a chat card's vote dialog): undefined while unknown, null once gone. */
export function useWatchedPoll(id: string): PollRecord | null | undefined {
  const { record } = useRecord<DataRecord>(pollsWhere, id);
  return record ? toPoll(openPoll(record)) : record;
}

/** Polls made end-to-end on this device (their record may not have arrived yet). */
const sealedHere = new Set<string>();

export function isSealedPoll(id: string): boolean {
  return sealedHere.has(id) || getEngine().record<DataRecord>(pollsWhere, id).peek()?.['e2e'] === true;
}

/** What to tell the person when the server refused a change. */
export function refusal(error: unknown): string {
  if (error instanceof NoKeys) return t('polls.e2ee.noKeys');
  if (isEngineError(error)) {
    if (error.code === 'offline') return t('polls.error.offline');
    if (error.message === 'closed' || error.jmapType === 'forbidden') return error.message === 'closed' ? t('polls.error.closed') : t('polls.error.forbidden');
    if (error.code === 'not_found' || error.jmapType === 'notFound') return t('polls.error.gone');
  }
  return t('polls.error.save');
}

function watch(handle: ChangeHandle): ChangeHandle {
  handle.done.catch((error: unknown) => {
    // Refused for good (closed, not yours, gone): drop it rather than keep retrying.
    if (isEngineError(error) && error.code === 'jmap') void getEngine().discard(handle.id);
    toast({ message: refusal(error), tone: 'error' });
  });
  return handle;
}

export interface PollOptionInput {
  readonly id: string;
  readonly label: string;
  /** A time poll's slot (ISO instants, plain even on an end-to-end poll). */
  readonly startsAt?: string;
  readonly endsAt?: string;
}

export interface PollPatch {
  readonly question?: string;
  readonly options?: readonly PollOptionInput[];
  readonly multi?: boolean;
  readonly visibility?: 'public' | 'private';
  readonly people?: readonly string[];
  readonly tagIds?: readonly number[];
  readonly closesAt?: string | null;
  readonly slug?: string;
  /** Group ids on the poll's people, and names excepted from them. */
  readonly groups?: readonly string[];
  readonly except?: readonly string[];
  /** The Planner's (planner flag): set when creating, and by the organizer until the first vote. */
  readonly kind?: PollKind;
  readonly quorum?: number | null;
  readonly showVoters?: boolean;
}

export function createPoll(props: PollPatch & { readonly question: string; readonly options: readonly PollOptionInput[] }): ChangeHandle {
  if (!e2eeFlag() || props.visibility !== 'private') return watch(getEngine().change({ ...pollsWhere, create: { poll: { ...props } }, label: t('polls.change.create') }));
  return watch(
    deferred(
      (async () => {
        const fields: Readonly<Record<string, unknown>> = { ...props };
        if (!(await startsSealed(fields))) return getEngine().change({ ...pollsWhere, create: { poll: fields }, label: t('polls.change.create') });
        const sealed = await sealedCreate(fields, claimPoll);
        sealedHere.add(String(sealed['id']));
        return getEngine().change({ ...pollsWhere, create: { poll: sealed }, label: t('polls.change.create') });
      })(),
    ),
  );
}

async function claimPoll(): Promise<string> {
  return (await getEngine().http.post<{ id: string }>('/api/next/polls/e2ee/claim', {})).id;
}

export function updatePoll(id: string, patch: PollPatch, label = t('polls.change.update')): ChangeHandle {
  if (isSealedPoll(id) && ('question' in patch || 'options' in patch)) {
    return watch(deferred(inOrder(id, async () => getEngine().change({ ...pollsWhere, update: { [id]: await sealPoll(id, { ...patch }) }, label }))));
  }
  return watch(getEngine().change({ ...pollsWhere, update: { [id]: { ...patch } }, label }));
}

/** Vote: the reader's whole set of picks (empty takes the vote back). */
export function vote(id: string, picks: readonly string[]): ChangeHandle {
  return watch(getEngine().change({ ...pollsWhere, update: { [id]: { myVotes: [...picks] } }, label: picks.length ? t('polls.change.vote') : t('polls.change.unvote') }));
}

/** Vote on a ranked poll: the reader's order, best first (empty takes the vote back). */
export function voteRanking(id: string, ranking: readonly string[]): ChangeHandle {
  const update = ranking.length ? { ranking: [...ranking] } : { myVotes: [] };
  return watch(getEngine().change({ ...pollsWhere, update: { [id]: update }, label: ranking.length ? t('polls.change.vote') : t('polls.change.unvote') }));
}

export function deletePoll(id: string): ChangeHandle {
  if (isSealedPoll(id)) unindexPoll(id);
  return watch(getEngine().change({ ...pollsWhere, destroy: [id], label: t('polls.change.delete') }));
}
