// "🔒 Encrypted" where the list would show a preview. The server can't read
// an encrypted message's text, so its preview is empty; rows like that with
// files are checked in batches (Email/get of their parts' types, once each
// per visit) and the PGP/MIME ones say so. Nothing runs with the flag off.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import { t } from '@shell';
import type { EmailBodyPart } from '../data/types';
import { isPgpMime } from './format';
import { e2eeFlag } from './lib';

const KEEP = 5_000;
const BATCH = 100;
const WAIT_MS = 150;

const known = signal<ReadonlyMap<string, boolean>>(new Map());
const queued = new Map<string, Set<string>>();
const asked = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

const keyOf = (account: string, id: string) => `${account}\n${id}`;

interface RowEmail {
  readonly id: string;
  readonly preview?: string | null;
  readonly hasAttachment?: boolean | null;
  readonly attachments?: readonly EmailBodyPart[] | null;
}

function learn(found: ReadonlyMap<string, boolean>): void {
  const next = new Map(known.value);
  for (const [key, value] of found) next.set(key, value);
  while (next.size > KEEP) next.delete(next.keys().next().value as string);
  known.value = next;
}

async function check(account: string, ids: readonly string[]): Promise<void> {
  const found = new Map<string, boolean>(ids.map((id) => [keyOf(account, id), false]));
  try {
    const [result] = await getEngine().jmap([['Email/get', { accountId: account, ids, properties: ['id', 'attachments'], bodyProperties: ['type'] }]]);
    for (const email of (result?.list ?? []) as readonly { id: string; attachments?: readonly EmailBodyPart[] }[]) {
      found.set(keyOf(account, email.id), isPgpMime(email.attachments));
    }
  } catch {
    // Asked again next visit; the row keeps its empty preview meanwhile.
  }
  learn(found);
}

function flush(): void {
  timer = null;
  for (const [account, ids] of queued) {
    const all = [...ids];
    for (let at = 0; at < all.length; at += BATCH) void check(account, all.slice(at, at + BATCH));
  }
  queued.clear();
}

function ask(account: string, id: string): void {
  const key = keyOf(account, id);
  if (asked.has(key)) return;
  asked.add(key);
  if (asked.size > KEEP) asked.clear();
  const ids = queued.get(account) ?? new Set<string>();
  queued.set(account, ids);
  ids.add(id);
  timer ??= setTimeout(flush, WAIT_MS);
}

/** Whether a list row is encrypted mail (asks the server for rows that might be). */
export function rowEncrypted(account: string, email: RowEmail): boolean {
  if (!e2eeFlag()) return false;
  if (email.attachments) return isPgpMime(email.attachments);
  if (email.preview || !email.hasAttachment) return false;
  const value = known.value.get(keyOf(account, email.id));
  if (value === undefined) ask(account, email.id);
  return value === true;
}

/** The preview for an encrypted row, or nothing. `dash`: the one-line shape's " — " before it. */
export function EncryptedPreview({ account, email, dash = false }: Readonly<{ account: string; email: RowEmail; dash?: boolean }>) {
  if (!rowEncrypted(account, email)) return null;
  const text = <span class="mail-e2ee-preview">🔒 {t('mail.e2ee.preview')}</span>;
  return dash ? <span class="mail-preview"> — {text}</span> : text;
}

/** Tests: forget what was learned. */
export function forgetRows(): void {
  known.value = new Map();
  queued.clear();
  asked.clear();
  if (timer) clearTimeout(timer);
  timer = null;
}
