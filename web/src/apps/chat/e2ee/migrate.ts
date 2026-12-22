// Chat's move to end to end (docs/e2ee-format.md §11, docs/build-notes/e2ee-built-D.md),
// run by lib/e2ee's migration runner once the person has turned encryption on.
//
// First the person is anchored in all their conversations (SYNC_PATH), so
// every chat space knows its members. Then for each of the person's
// conversations, in id order and 50 at a time: a
// ready one (everyone in it has encryption on) gets its space (epoch 0 = the
// old conversation key, epoch 1 new); an end-to-end one gets its plain name
// and photo sealed and the server's old key copies deleted (./tidy). Chats
// not ready yet are left: ./runtime tidies them when they become end to end.
// Finally the private key in the person's old server-held key backup is
// dropped. Progress is the last id done, so a rerun picks up after it, and
// everything here is safe to do twice.
import type { MigrateContext, Migration } from '@lib/e2ee';
import { chatApi } from '../data/api';
import { me } from '../data/store';
import type { Conversation } from '../data/types';
import { chatSpaceOf, loadLib } from './lib';
import { registerLegacySource } from './legacy';
import { tidyConversation } from './tidy';
import { noteTidied } from './tidied';
import { myName } from './state';

export const BATCH = 50;
export const IDENTITY_PATH = '/api/chat/e2ee/identity';
/**
 * Anchors the person in all their conversations (aird/plugins/chat/e2ee.py).
 * A chat space finds its members through anchors; a group made before the
 * e2ee flag was on has none, so without this its space has no members and
 * every member is told "You're not in this anymore".
 */
export const SYNC_PATH = '/api/chat/e2ee/sync';

interface Note {
  /** The last conversation id done (conversations go in id order). */
  readonly after?: string;
  readonly identity?: boolean;
}

async function moveOne(c: Conversation): Promise<void> {
  const space = await chatSpaceOf(c.id);
  await space.refresh().catch(() => undefined);
  const status = space.status.value;
  if (!status.e2e && status.ready) await space.ensure().catch(() => false);
  if (!space.status.value.e2e) return;
  const result = await tidyConversation(c);
  if (result.cleaned) noteTidied(c.id);
}

function byId(a: Conversation, b: Conversation): number {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

const migrate: Migration = async (ctx: MigrateContext) => {
  const note = (ctx.saved ?? {}) as Note;
  const user = me.value || myName();
  // Without who is signed in, the old keys can't be read: try again on the next run.
  if (!user) throw new Error('chat: not signed in yet');
  await registerLegacySource(user);
  // Before the first space is looked at; a failure throws, so the run is tried again.
  if (!note.after) await (await loadLib()).keysRequest('POST', SYNC_PATH, {});
  const all = [...(await chatApi.conversations()).conversations].sort(byId);
  const after = typeof note.after === 'string' ? note.after : '';
  const left = after ? all.filter((c) => c.id > after) : all;
  let done = all.length - left.length;
  for (let at = 0; at < left.length; at += BATCH) {
    if (ctx.signal.aborted) return;
    const batch = left.slice(at, at + BATCH);
    for (const c of batch) {
      if (ctx.signal.aborted) return;
      await moveOne(c).catch(() => undefined);
    }
    done += batch.length;
    await ctx.progress(done, all.length, { after: batch[batch.length - 1]!.id, identity: note.identity === true });
  }
  if (ctx.signal.aborted || note.identity === true) return;
  const lib = await loadLib();
  await lib.keysRequest('POST', IDENTITY_PATH, {});
  await ctx.progress(all.length, all.length, { after: all[all.length - 1]?.id ?? '', identity: true });
};

export default migrate;
