// Moving the person's own meeting titles to end-to-end (docs/e2ee-format.md
// §11; lib/e2ee/migrate.ts runs it once they turn encryption on).
//
// GET /api/meet/e2ee/plain lists the meetings they organise whose title is
// still plain (invite only, not booked), 50 at a time. For each one whose
// space can be end to end now (ensure(): everyone in it has turned encryption
// on), the title is sealed; the batch goes to POST /api/meet/e2ee/seal with
// the plain title it was read as (`base`, the If-Match: one changed meanwhile
// is left for the next run). The server renames the calendar events "Aird
// meeting". Meetings not ready yet are sealed later, when the organiser opens
// them (data/save.ts sealIfDue). Resumable from the saved `after`, and safe to
// run again: sealed titles are no longer listed. Short names made from old
// titles stay, so links already sent keep working.
import { isEngineError } from '@engine';
import type { Migration } from '@lib/e2ee';
import { space } from '@lib/e2ee';
import { plainTitles, sealTitles } from '../data/api';
import { meetSpace, rememberOpened, TITLE_FIELD } from '../data/sealed';

/** Waits after a 429 before the same batch goes again. */
const RETRY_MS = [2_000, 5_000, 15_000];

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      done();
    });
  });
}

/** Meet is off or not this person's (404, 403): nothing to move. */
function nothingHere(error: unknown): boolean {
  return isEngineError(error) && (error.status === 404 || error.status === 403);
}

interface Item {
  readonly id: string;
  readonly title: string;
  readonly base: string;
}

async function sendBatch(items: readonly Item[], signal: AbortSignal): Promise<number> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return (await sealTitles(items)).sealed.length;
    } catch (error) {
      const delay = RETRY_MS[attempt];
      if (!isEngineError(error, 'rate_limited') || delay === undefined || signal.aborted) throw error;
      await wait(delay, signal);
    }
  }
}

/** The page's titles sealed, for the meetings whose space can be end to end now; null once aborted. */
async function sealPage(items: readonly { id: string; title: string }[], signal: AbortSignal): Promise<Item[] | null> {
  const batch: Item[] = [];
  for (const item of items) {
    if (signal.aborted) return null;
    const handle = space(meetSpace(item.id));
    // Not ready (someone hasn't turned encryption on, a key changed): left for later.
    const ready = await handle.ensure().catch(() => false);
    if (!ready) continue;
    const sealed = await handle.seal(TITLE_FIELD, item.title);
    rememberOpened(sealed, item.title);
    batch.push({ id: item.id, title: sealed, base: item.title });
  }
  return batch;
}

/** The next page of plain titles; null when Meet has nothing here (off, or not this person's). */
async function nextPage(after: string): Promise<Awaited<ReturnType<typeof plainTitles>> | null> {
  try {
    return await plainTitles(after);
  } catch (error) {
    if (nothingHere(error)) return null;
    throw error;
  }
}

const migrate: Migration = async (ctx) => {
  const saved = ctx.saved ?? {};
  let after = typeof saved['after'] === 'string' ? saved['after'] : '';
  let done = typeof saved['done'] === 'number' ? saved['done'] : 0;
  while (!ctx.signal.aborted) {
    const page = await nextPage(after);
    if (!page) return;
    const batch = await sealPage(page.items, ctx.signal);
    if (!batch) return;
    if (batch.length) done += await sendBatch(batch, ctx.signal);
    if (ctx.signal.aborted) return;
    after = page.next ?? after;
    await ctx.progress(done, null, { after, done });
    if (!page.next) return;
  }
};

export default migrate;
