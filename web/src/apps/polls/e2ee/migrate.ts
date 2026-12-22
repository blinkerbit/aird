// Moving the person's own private polls to end-to-end (docs/e2ee-format.md
// §11; lib/e2ee/migrate.ts runs it once they turn encryption on). For each
// one whose space can be end-to-end now (ensure(): everyone on it has turned
// encryption on), the question and every option's label are sealed in place
// (option ids, and so the votes, stay) and PUT, at most 50 polls at a time,
// to /api/next/polls/e2ee/migrate (device-signed) with the `updatedAt` read
// (`ifMatch`): a poll changed meanwhile is left for the next run. Its short
// name becomes random. Public polls stay public (never end-to-end). Safe to
// run again: sealed polls are skipped.
import { getEngine, isEngineError } from '@engine';
import type { Migration } from '@lib/e2ee';
import { keysRequest, space } from '@lib/e2ee';
import { looksSealed, optionField, pollSpace, QUESTION_FIELD, remember } from './sealed';

export const BATCH = 50;
const RETRY_MS = [2_000, 5_000, 15_000];

type Raw = Readonly<Record<string, unknown>>;
const str = (value: unknown) => (typeof value === 'string' ? value : '');

interface MoveReply {
  readonly done: readonly string[];
  readonly conflicts: Readonly<Record<string, string>>;
  readonly refused: Readonly<Record<string, string>>;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      done();
    });
  });
}

async function send(polls: readonly Raw[], signal?: AbortSignal): Promise<MoveReply> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await keysRequest<MoveReply>('PUT', '/api/next/polls/e2ee/migrate', { polls });
    } catch (error) {
      const delay = RETRY_MS[attempt];
      if (!isEngineError(error, 'rate_limited') || delay === undefined || signal?.aborted) throw error;
      await wait(delay, signal);
    }
  }
}

/** Two times are the same second (a poll's `updatedAt` is to the second; the server keeps its time finer). */
function sameSecond(a: string, b: string): boolean {
  const first = Date.parse(a);
  const second = Date.parse(b);
  return Number.isFinite(first) && Number.isFinite(second) && Math.floor(first / 1000) === Math.floor(second / 1000);
}

/**
 * PUT polls sealed for the move. The server compares `ifMatch` with the time
 * it stored, finer than the record's `updatedAt`: a "conflict" at the same
 * second is the poll as read, so it goes once more with the server's time.
 */
async function put(polls: readonly Raw[], signal?: AbortSignal): Promise<MoveReply> {
  const reply = await send(polls, signal);
  const again = polls.flatMap((poll): Raw[] => {
    const stored = reply.conflicts[str(poll['id'])];
    return stored !== undefined && stored !== poll['ifMatch'] && sameSecond(stored, str(poll['ifMatch'])) ? [{ ...poll, ifMatch: stored }] : [];
  });
  if (!again.length) return reply;
  const retried = await send(again, signal);
  const conflicts: Record<string, string> = { ...reply.conflicts };
  for (const poll of again) delete conflicts[str(poll['id'])];
  return { done: [...reply.done, ...retried.done], conflicts: { ...conflicts, ...retried.conflicts }, refused: { ...reply.refused, ...retried.refused } };
}

/** One poll sealed for the migration, or null when its space can't be end-to-end yet. */
export async function sealedForMove(raw: Raw): Promise<Raw | null> {
  const id = str(raw['id']);
  const handle = space(pollSpace(id));
  if (!(await handle.ensure())) return null;
  const seal = async (field: string, value: string) => {
    if (looksSealed(value)) return value;
    const sealed = await handle.seal(field, value);
    remember(sealed, value);
    return sealed;
  };
  const options = Array.isArray(raw['options']) ? (raw['options'] as readonly Raw[]) : [];
  return {
    id,
    ifMatch: str(raw['updatedAt']),
    question: await seal(QUESTION_FIELD, str(raw['question'])),
    options: await Promise.all(options.map(async (option) => ({ id: str(option['id']), label: await seal(optionField(str(option['id'])), str(option['label'])) }))),
  };
}

const plainPoll = (raw: Raw) =>
  !looksSealed(raw['question']) || (Array.isArray(raw['options']) && (raw['options'] as readonly Raw[]).some((option) => !looksSealed(option['label'])));

/** Polls being moved now (opening one and "Make private and encrypt" at once move it once). */
const moving = new Map<string, Promise<boolean>>();

/**
 * Seal one of the person's own private polls now (ui.tsx, when they open it):
 * true once nothing of it is plain, false when its space can't be end-to-end
 * yet, it isn't theirs, or it changed meanwhile (the next open tries again).
 */
export function movePoll(pollId: string): Promise<boolean> {
  let move = moving.get(pollId);
  if (!move) {
    move = moveOne(pollId).finally(() => moving.delete(pollId));
    moving.set(pollId, move);
  }
  return move;
}

async function moveOne(pollId: string): Promise<boolean> {
  const reply = await getEngine().http.post<{ list?: readonly Raw[] }>('/api/next/polls/get', { type: 'Poll', account: 'me', ids: [pollId] });
  const raw = reply.list?.[0];
  if (!raw || raw['mine'] !== true || raw['visibility'] === 'public') return false;
  if (!plainPoll(raw)) return true;
  const sealed = await sealedForMove(raw);
  if (!sealed) return false;
  return (await put([sealed])).done.includes(pollId);
}

const migrate: Migration = async (ctx) => {
  let all: readonly Raw[];
  try {
    all = (await getEngine().http.post<{ list?: readonly Raw[] }>('/api/next/polls/get', { type: 'Poll', account: 'me', ids: null })).list ?? [];
  } catch (error) {
    if (isEngineError(error) && (error.status === 404 || error.status === 403)) return;
    throw error;
  }
  const mine = all.filter((raw) => raw['mine'] === true && raw['visibility'] === 'private' && plainPoll(raw));
  let done = typeof ctx.saved?.['done'] === 'number' ? ctx.saved['done'] : 0;
  for (let start = 0; start < mine.length; start += BATCH) {
    if (ctx.signal.aborted) return;
    const batch: Raw[] = [];
    for (const raw of mine.slice(start, start + BATCH)) {
      const sealed = await sealedForMove(raw);
      if (sealed) batch.push(sealed);
    }
    if (!batch.length) continue;
    const reply = await put(batch, ctx.signal);
    done += reply.done.length;
    await ctx.progress(done, null, { done });
  }
};

export default migrate;
