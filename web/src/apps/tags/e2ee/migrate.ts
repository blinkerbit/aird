// Moving your own tag names to end to end (docs/e2ee-format.md §11), run by
// lib/e2ee's migration runner once you turn encryption on. In batches of 50,
// oldest tag first: a personal tag's name is sealed in your own space, a shared
// tag's in its tag:<id> space when everyone on it is on (otherwise it stays
// readable, and Tags seals it later, once they are). Each batch goes to
// POST /api/next/tags/seal with every tag's version (the If-Match): a tag
// renamed meanwhile comes back `stale` and is read again once. Names already
// sealed are skipped, so running it again from any point is safe.
// Automatic tags (✦) are never in the list: their names are fixed keys.
import type { Migration } from '@lib/e2ee';
import { getEngine } from '@engine';
import type { MyTag } from '../data/api';
import { getRawOverview } from '../data/api';
import { isSealedName, nameField, nameTarget, sealer } from './names';
import { sharedAfter } from './save';

export const BATCH = 50;

interface SealReply {
  readonly sealed: readonly number[];
  readonly stale: readonly number[];
  readonly skipped: readonly number[];
}

const todo = (tags: readonly MyTag[], after: number) =>
  tags.filter((tag) => !isSealedName(tag.name) && tag.version !== undefined && tag.id > after).sort((left, right) => left.id - right.id);

type Lib = NonNullable<Awaited<ReturnType<typeof sealer>>>;
interface SealItem {
  readonly id: number;
  readonly name: string;
  readonly nameSpace: string;
  readonly version: string;
}

/** The batch's names sealed where each goes; a tag shared with someone who isn't on yet stays readable for now. */
async function sealBatch(lib: Lib, batch: readonly MyTag[]): Promise<SealItem[]> {
  const items: SealItem[] = [];
  for (const tag of batch) {
    const target = await nameTarget(lib, tag.id, sharedAfter(tag, {}));
    if (!target.space || tag.version === undefined) continue;
    const name = await lib.space(target.space).seal(nameField(tag.id), tag.name);
    items.push({ id: tag.id, name, nameSpace: target.space, version: tag.version });
  }
  return items;
}

const migrate: Migration = async (ctx) => {
  const lib = await sealer();
  if (!lib) throw new Error('tags: this device cannot seal yet');
  const after = typeof ctx.saved?.['after'] === 'number' ? ctx.saved['after'] : 0;
  const queue = todo((await getRawOverview(ctx.signal)).tags, after);
  const total = queue.length;
  let done = 0;
  let last = after;
  let retried = false;
  while (queue.length && !ctx.signal.aborted) {
    const batch = queue.splice(0, BATCH);
    const items = await sealBatch(lib, batch);
    const reply = items.length ? await getEngine().http.post<SealReply>('/api/next/tags/seal', { tags: items }) : null;
    if (reply?.stale.length && !retried) {
      // Renamed since it was read: read those once more and put them at the back.
      retried = true;
      const fresh = (await getRawOverview(ctx.signal)).tags.filter((tag) => reply.stale.includes(tag.id));
      queue.push(...todo(fresh, 0));
    }
    done += batch.length;
    last = Math.max(last, ...batch.map((tag) => tag.id));
    await ctx.progress(Math.min(done, total), total, { after: last });
  }
};

export default migrate;
