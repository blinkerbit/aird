// Moving the person's own lists to end-to-end (docs/e2ee-format.md §11;
// lib/e2ee/migrate.ts runs it once they turn encryption on).
//
// For each private list they own whose space can be end-to-end now (ensure():
// everyone on it has turned encryption on), this device seals its lines, its
// meetings' titles and, last, its title and description, and PUTs them to
// /api/next/lists/e2ee/migrate (device-signed) at most 50 at a time, each with
// the `updatedAt` it was read at (`ifMatch`): one changed meanwhile is left
// for the next run. The server deletes the plain copies in the same
// transaction (the op log and activity of each line, all of the list's when
// the list itself goes) and gives the list a random short name.
//
// Lists shared with you move when their owner's device moves them; lists not
// ready yet move when their owner opens them (ui.tsx). Safe to run again:
// what is sealed already is skipped. Public lists stay as they are (public is
// never end-to-end: "Make private and encrypt" moves one).
import { getEngine, isEngineError } from '@engine';
import type { Migration } from '@lib/e2ee';
import { keysRequest, space } from '@lib/e2ee';
import { EVENT_TITLE_FIELD, itemField, listSpace, looksSealed, NOTES_FIELD, plannerOn, remember, TITLE_FIELD } from './sealed';

/** Records in one PUT (the server's limit). */
export const BATCH = 50;
/** Waits after a 429 before the same batch goes again. */
const RETRY_MS = [2_000, 5_000, 15_000];

type Raw = Readonly<Record<string, unknown>>;
const str = (value: unknown) => (typeof value === 'string' ? value : '');

interface MoveReply {
  readonly done: { readonly lists: readonly string[]; readonly items: readonly string[]; readonly events: readonly string[] };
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

async function put(body: Raw, signal?: AbortSignal): Promise<MoveReply> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await keysRequest<MoveReply>('PUT', '/api/next/lists/e2ee/migrate', body);
    } catch (error) {
      const delay = RETRY_MS[attempt];
      if (!isEngineError(error, 'rate_limited') || delay === undefined || signal?.aborted) throw error;
      await wait(delay, signal);
    }
  }
}

const isPlain = (value: unknown) => typeof value === 'string' && value !== '' && !looksSealed(value);

function plainLabels(raw: Raw): readonly string[] | null {
  const labels = Array.isArray(raw['labels']) ? (raw['labels'] as unknown[]).filter((entry): entry is string => typeof entry === 'string') : [];
  if (!labels.length) return null;
  return labels.length === 1 && looksSealed(labels[0]) ? null : labels;
}

async function lines(listId: string): Promise<readonly Raw[]> {
  const reply = await getEngine().http.post<{ list?: readonly Raw[] }>('/api/next/lists/get', { type: 'ListItem', account: listId, ids: null });
  return reply.list ?? [];
}

async function listRecord(listId: string): Promise<Raw | null> {
  const reply = await getEngine().http.post<{ list?: readonly Raw[] }>('/api/next/lists/get', { type: 'List', account: 'me', ids: [listId] });
  return reply.list?.[0] ?? null;
}

/**
 * Move one list (the owner's device): true once it is end-to-end and nothing
 * plain is left, false when its space can't be end-to-end yet (or it isn't yours).
 */
type Handle = ReturnType<typeof space>;

function sealer(handle: Handle) {
  return async (field: string, value: unknown) => {
    if (!isPlain(value)) return str(value);
    const sealed = await handle.seal(field, value);
    remember(sealed, value);
    return sealed;
  };
}

/** The list's lines that still have plain text, notes or labels, sealed for the PUT. */
async function sealedLines(handle: Handle, listId: string, raws: readonly Raw[]): Promise<Raw[]> {
  const seal = sealer(handle);
  const items: Raw[] = [];
  for (const raw of raws) {
    const id = str(raw['id']);
    const labels = plainLabels(raw);
    if (!isPlain(raw['text']) && !isPlain(raw['notes']) && !labels) continue;
    items.push({
      listId,
      id,
      ifMatch: str(raw['updatedAt']),
      text: await seal(itemField(id, 'text'), raw['text']),
      notes: await seal(itemField(id, 'notes'), raw['notes']),
      labels: labels ? [await handle.sealJSON(itemField(id, 'labels'), labels)] : (raw['labels'] ?? []),
    });
  }
  return items;
}

/**
 * Open tasks with a due date that still read in plain: their first line, as the
 * calendar title their entries show (the move carries only sealed words, so
 * without it every entry would say "Aird task", docs/planner-api.md §5).
 */
function calendarTitles(record: Raw, raws: readonly Raw[]): Record<string, { calendarTitle: string }> {
  const out: Record<string, { calendarTitle: string }> = {};
  if (!plannerOn() || record['hideCalendarTitles'] === true) return out;
  for (const raw of raws) {
    const words = (str(raw['text']).trim().split('\n', 1)[0] ?? '').trim();
    const due = Boolean(raw['dueAt'] || raw['dueDate']);
    if (raw['kind'] === 'checkbox' && due && raw['done'] !== true && isPlain(raw['text']) && words) out[str(raw['id'])] = { calendarTitle: words.slice(0, 200) };
  }
  return out;
}

export async function moveList(listId: string, signal?: AbortSignal): Promise<boolean> {
  const record = await listRecord(listId);
  if (!record || record['mine'] !== true || record['visibility'] === 'public') return false;
  const handle = space(listSpace(listId));
  if (!(await handle.ensure())) return false;
  const seal = sealer(handle);
  const raws = await lines(listId);
  const titles = calendarTitles(record, raws);
  const items = await sealedLines(handle, listId, raws);
  let left = false;
  for (let start = 0; start < items.length; start += BATCH) {
    if (signal?.aborted) return false;
    const reply = await put({ items: items.slice(start, start + BATCH) }, signal);
    left ||= Object.keys(reply.conflicts).length > 0 || Object.keys(reply.refused).length > 0;
  }
  const { events } = await getEngine().http.get<{ events: readonly { id: string; title: string }[] }>('/api/next/lists/e2ee/events', { query: { list: listId } });
  const sealedEvents = await Promise.all(events.map(async (event) => ({ listId, id: event.id, title: await seal(EVENT_TITLE_FIELD, event.title || ' ') })));
  for (let start = 0; start < sealedEvents.length; start += BATCH) {
    await put({ events: sealedEvents.slice(start, start + BATCH) }, signal);
  }
  if (left) return false;
  const moved = await moveTitle(listId, record, seal, signal);
  // Only after the list's own move: a change to its lines changes the list's updatedAt, which that
  // move is matched on. Best effort: an entry left saying "Aird task" gets its title when the task next changes.
  if (Object.keys(titles).length) {
    void getEngine()
      .http.post('/api/next/lists/set', { type: 'ListItem', account: listId, update: titles })
      .catch(() => undefined);
  }
  return moved;
}

/** The list's own title and description, last: true once they are sealed. */
async function moveTitle(listId: string, record: Raw, seal: ReturnType<typeof sealer>, signal?: AbortSignal): Promise<boolean> {
  if (!isPlain(record['title']) && !isPlain(record['notes'])) return true;
  const reply = await put(
    {
      lists: [
        {
          id: listId,
          ifMatch: str(record['updatedAt']),
          title: await seal(TITLE_FIELD, record['title']),
          notes: await seal(NOTES_FIELD, record['notes']),
        },
      ],
    },
    signal,
  );
  return reply.done.lists.includes(listId);
}

/** Lists has nothing here (off, or not this person's): nothing to move. */
function nothingHere(error: unknown): boolean {
  return isEngineError(error) && (error.status === 404 || error.status === 403);
}

const migrate: Migration = async (ctx) => {
  let all: readonly Raw[];
  try {
    const reply = await getEngine().http.post<{ list?: readonly Raw[] }>('/api/next/lists/get', { type: 'List', account: 'me', ids: null });
    all = reply.list ?? [];
  } catch (error) {
    if (nothingHere(error)) return;
    throw error;
  }
  const saved = ctx.saved ?? {};
  const moved = new Set(Array.isArray(saved['moved']) ? (saved['moved'] as unknown[]).filter((id): id is string => typeof id === 'string') : []);
  const mine = all.filter((raw) => raw['mine'] === true && raw['visibility'] !== 'public');
  let done = moved.size;
  for (const raw of mine) {
    if (ctx.signal.aborted) return;
    const id = str(raw['id']);
    if (!id || moved.has(id)) continue;
    if (await moveList(id, ctx.signal)) {
      moved.add(id);
      done += 1;
      await ctx.progress(done, mine.length, { moved: [...moved] });
    }
  }
};

export default migrate;
