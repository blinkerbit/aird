// Which end-to-end chats this device has tidied (./tidy), so the runtime
// doesn't ask again on every page.
import { readStored, writeStored } from '@lib/storage';

const KEY = 'aird.chat.e2ee.tidied';
/** Kept at most (the oldest go first; tidying again is harmless). */
const MAX = 2000;

export function tidied(): ReadonlySet<string> {
  return new Set(readStored<string[]>(KEY, 'local') ?? []);
}

export function noteTidied(conversationId: string): void {
  const list = (readStored<string[]>(KEY, 'local') ?? []).filter((id) => id !== conversationId);
  list.push(conversationId);
  writeStored(KEY, list.slice(-MAX), 'local');
}

/** Tests. */
export function forgetTidied(): void {
  writeStored(KEY, [], 'local');
}
