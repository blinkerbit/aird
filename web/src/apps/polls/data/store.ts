// Polls on the page: the reader's polls, one poll, and the changes the screen
// makes. Everything goes through the engine (../source.ts), so a vote shows at
// once, survives a reload and is sent when the device is back online.
import { useEffect } from 'preact/hooks';
import { getEngine, isEngineError, useQuery } from '@engine';
import type { ChangeHandle, DataRecord, Where } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@shell';
import type { PollRecord } from './model';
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
    if (raw) polls.push(toPoll(raw));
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
  return raw ? toPoll(raw) : raw;
}

/** What to tell the person when the server refused a change. */
export function refusal(error: unknown): string {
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
}

export function createPoll(props: PollPatch & { readonly question: string; readonly options: readonly PollOptionInput[] }): ChangeHandle {
  return watch(getEngine().change({ ...pollsWhere, create: { poll: { ...props } }, label: t('polls.change.create') }));
}

export function updatePoll(id: string, patch: PollPatch, label = t('polls.change.update')): ChangeHandle {
  return watch(getEngine().change({ ...pollsWhere, update: { [id]: { ...patch } }, label }));
}

/** Vote: the reader's whole set of picks (empty takes the vote back). */
export function vote(id: string, picks: readonly string[]): ChangeHandle {
  return watch(getEngine().change({ ...pollsWhere, update: { [id]: { myVotes: [...picks] } }, label: picks.length ? t('polls.change.vote') : t('polls.change.unvote') }));
}

export function deletePoll(id: string): ChangeHandle {
  return watch(getEngine().change({ ...pollsWhere, destroy: [id], label: t('polls.change.delete') }));
}

/** Polls changed elsewhere (the old page, chat): ask the server for a new state. */
export async function nudge(): Promise<void> {
  await getEngine().http.post('/api/next/polls/nudge', {});
}
