// End-to-end items in search: the server can't read them, so each section
// puts what this device opened into the device's encrypted index
// (lib/e2ee search: kinds 'list', 'line', 'poll', 'meet', 'refs', …). Here
// that index is asked alongside the server's results, and the two are merged
// with no item twice and each hit labelled with its section.
//
// lib/e2ee is loaded only with the e2ee flag on, and only for a search.
import type { SearchHit } from '@contracts/search';
import type { IconName, MessageKey } from '@contracts/ui';
import type { EntityRef } from '@contracts/wire.generated';
import { loadE2EE } from '@kit/e2ee/lib';
import type { SearchHit as DeviceDoc } from '@lib/e2ee/types';
import { t, useMe } from '@shell';

const MIN_CHARS = 2;

interface KindInfo {
  readonly section: MessageKey;
  readonly icon: IconName;
  readonly ref: EntityRef['kind'];
}

/** Each section's kind in the device index: its label, icon and reference kind. */
const KINDS: Readonly<Record<string, KindInfo>> = {
  list: { section: 'search.device.lists', icon: 'list-checks', ref: 'lists.list' },
  line: { section: 'search.device.lists', icon: 'check', ref: 'lists.item' },
  poll: { section: 'search.device.polls', icon: 'vote', ref: 'polls.poll' },
  meet: { section: 'search.device.meet', icon: 'video', ref: 'meet.room' },
  chat: { section: 'search.device.chat', icon: 'message', ref: 'chat.message' },
  message: { section: 'search.device.chat', icon: 'message', ref: 'chat.message' },
  mail: { section: 'search.device.mail', icon: 'mail', ref: 'mail.email' },
  tag: { section: 'search.device.tags', icon: 'tag', ref: 'tags.tag' },
  refs: { section: 'search.device.refs', icon: 'link', ref: 'files.path' },
  vault: { section: 'search.device.vault', icon: 'lock', ref: 'files.path' },
};
const OTHER: KindInfo = { section: 'search.device.other', icon: 'lock', ref: 'files.path' };

export function kindInfo(kind: string): KindInfo {
  return KINDS[kind] ?? OTHER;
}

/** The e2ee flag, as /api/me says. */
export function deviceSearchOn(): boolean {
  return useMe()?.flags['e2ee'] === true;
}

/** The id a hit is known by in the device index (`line:<id>`, `poll:<id>`): the part after the kind. */
function plainId(doc: DeviceDoc): string {
  const at = doc.id.indexOf(':');
  return at > 0 && doc.id.slice(0, at) === doc.kind ? doc.id.slice(at + 1) : doc.id;
}

/**
 * Kinds whose document title is the place the text is in (a line's list, a
 * chat message's conversation): the hit is the text, and the place goes under it.
 */
const IN_PLACE = new Set(['line', 'chat', 'message']);

const SEALED = /^e2e1\.\d{1,9}\./;

/** A device document as a search hit: "Lists · end-to-end" (or "Chat · Family · end-to-end") under it. */
export function hitOfDoc(doc: DeviceDoc): SearchHit {
  const info = kindInfo(doc.kind);
  const first = doc.text.trim().split('\n', 1)[0] ?? '';
  // A name that didn't open is left out rather than shown sealed.
  const name = doc.title && !SEALED.test(doc.title) ? doc.title : '';
  const inPlace = IN_PLACE.has(doc.kind);
  const title = inPlace ? first : name || first;
  const where = inPlace && name ? `${t(info.section)} · ${name}` : t(info.section);
  return {
    ref: { kind: info.ref, id: plainId(doc), title, url: doc.url },
    title: title || '—',
    subtitle: t('search.device.subtitle', { section: where }),
    icon: info.icon,
    at: doc.at,
    // Scaled like the server providers' (0..1), a little under an exact title match.
    score: Math.min(0.9, 0.3 + doc.score * 0.15),
  };
}

const keyOf = (hit: SearchHit) => `${hit.ref.kind}|${hit.ref.id}`;
const urlOf = (hit: SearchHit) => hit.ref.url ?? '';

/** Server and device hits together: each item once (the server's copy wins), best first, then newest. */
export function mergeHits(server: readonly SearchHit[], device: readonly SearchHit[]): SearchHit[] {
  const seen = new Set<string>();
  const urls = new Set<string>();
  const out: SearchHit[] = [];
  for (const hit of [...server, ...device]) {
    const key = keyOf(hit);
    const url = urlOf(hit);
    if (seen.has(key) || (url && urls.has(url))) continue;
    seen.add(key);
    if (url) urls.add(url);
    out.push(hit);
  }
  return out.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.at ?? 0) - (a.at ?? 0));
}

/** What the device index finds for `text` (every section's kinds), as search hits; [] with the flag off. */
export async function deviceHits(text: string, opts: { limit: number; signal?: AbortSignal; on?: boolean }): Promise<SearchHit[]> {
  const words = text.trim();
  if (words.length < MIN_CHARS || !(opts.on ?? deviceSearchOn())) return [];
  try {
    const lib = await loadE2EE();
    if (opts.signal?.aborted) return [];
    const docs = await lib.search.query(words, { limit: opts.limit });
    if (opts.signal?.aborted) return [];
    return mergeHits([], docs.map(hitOfDoc));
  } catch {
    // No index on this device (never opened anything end-to-end, or storage refused): nothing found.
    return [];
  }
}
