// The key log (format §4): an append-only list per person, each entry naming
// the hash of the one before. hash = b64u(SHA-256(canon(entry))) over the entry
// without its own `hash`. A verified log is kept as its head (seq and hash) and
// its facts (the newest entry of each kind and subject), so the next check
// only needs the entries after the head.
import { b64u } from '../crypto/bytes';
import { canonBytes } from '../crypto/canon';
import { sha256 } from '../crypto/hash';
import type { LogEntry } from '../api';

/**
 * The log entry's hash, computed from its fields (never trusted from the server).
 * `why` is hashed only when present (format §4; the server's wire.entry_hash),
 * so entries without it keep their hashes.
 */
export function logEntryHash(entry: Omit<LogEntry, 'hash'> & { hash?: string }): string {
  const fields: Record<string, unknown> = { seq: entry.seq, user: entry.user, kind: entry.kind, subject: entry.subject, body: entry.body, prev: entry.prev, at: entry.at };
  // The server sends no `why` when there is none; null is treated the same, as on the server.
  const why: unknown = entry.why;
  if (why !== undefined && why !== null) fields['why'] = why;
  return b64u(sha256(canonBytes(fields)));
}

/** body = b64u(SHA-256(canon(bundle | record | unlock))). */
export function logBody(value: unknown): string {
  return b64u(sha256(canonBytes(value)));
}

export interface ChainCheck {
  readonly ok: boolean;
  /** Entries in seq order (only when ok). */
  readonly entries: readonly LogEntry[];
  readonly reason?: string;
}

/** The newest verified entry: what the next answer must continue from. */
export interface LogHead {
  readonly seq: number;
  readonly hash: string;
}

/** The newest entry of one kind about one subject. */
export interface LogFact {
  readonly seq: number;
  readonly body: string;
  readonly at: number;
}

/** A verified log, boiled down: `kind|subject` → its newest entry. */
export type LogFacts = Readonly<Record<string, LogFact>>;

export const factKey = (kind: string, subject: string): string => `${kind}|${subject}`;

/** `base` plus `entries` (in seq order): later entries replace earlier ones of the same kind and subject. */
export function factsOf(entries: readonly LogEntry[], base: LogFacts = {}): LogFacts {
  const out: Record<string, LogFact> = { ...base };
  for (const entry of entries) out[factKey(entry.kind, entry.subject)] = { seq: entry.seq, body: entry.body, at: entry.at };
  return out;
}

/** The newest fact among `kinds` (for one subject, or any subject), with its kind and subject. */
export function newestFact(facts: LogFacts, kinds: readonly string[], subject?: string): (LogFact & { kind: string; subject: string }) | null {
  let best: (LogFact & { kind: string; subject: string }) | null = null;
  for (const [key, fact] of Object.entries(facts)) {
    const cut = key.indexOf('|');
    const kind = key.slice(0, cut);
    const about = key.slice(cut + 1);
    if (!kinds.includes(kind) || (subject !== undefined && about !== subject)) continue;
    if (!best || fact.seq > best.seq) best = { ...fact, kind, subject: about };
  }
  return best;
}

/**
 * Hashes recomputed, prev links followed, seq increasing, all for `user`:
 * from the start of the log, or continuing from `from` (a head verified before).
 */
export function checkChain(user: string, log: readonly LogEntry[] | undefined, from?: LogHead): ChainCheck {
  const entries = [...(log ?? [])].sort((a, b) => a.seq - b.seq);
  let prev = from?.hash ?? '';
  let lastSeq = from?.seq ?? -Infinity;
  for (const entry of entries) {
    if (entry.user !== user) return { ok: false, entries: [], reason: 'log entry for someone else' };
    if (!Number.isSafeInteger(entry.seq) || entry.seq <= lastSeq) return { ok: false, entries: [], reason: 'log out of order' };
    if (entry.prev !== prev) return { ok: false, entries: [], reason: 'log chain broken' };
    let hash: string;
    try {
      hash = logEntryHash(entry);
    } catch {
      return { ok: false, entries: [], reason: 'log entry malformed' };
    }
    if (hash !== entry.hash) return { ok: false, entries: [], reason: 'log hash mismatch' };
    prev = hash;
    lastSeq = entry.seq;
  }
  return { ok: true, entries };
}
