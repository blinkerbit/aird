// Tags in the app-wide search (and quick open): your tags, the ones shared
// with you, the admin's and the automatic ones (by translated name or fixed
// key), by name; "tag:photo" and "#photo" work too. The list is fetched once
// a minute at most.
import type { SearchHit, SearchProvider } from '@contracts/search';
import type { IconName } from '@contracts/ui';
import { t } from '@shell';
import type { Overview } from './data/api';
import { getOverview, total } from './data/api';

const FRESH_MS = 60_000;
let cached: { readonly at: number; readonly load: Promise<Overview> } | null = null;

function overview(): Promise<Overview> {
  if (!cached || Date.now() - cached.at > FRESH_MS) {
    const load = getOverview();
    cached = { at: Date.now(), load };
    load.catch(() => {
      cached = null;
    });
  }
  return cached.load;
}

/** For tests. */
export function forget(): void {
  cached = null;
}

function score(name: string, wanted: string): number {
  const lower = name.toLocaleLowerCase();
  if (lower === wanted) return 1;
  return lower.startsWith(wanted) ? 0.8 : 0.5;
}

function hit(id: string, name: string, url: string, subtitle: string, icon: IconName, weight: number, wanted: string): SearchHit {
  return { ref: { kind: 'tags.tag', id, title: name, url }, title: name, subtitle, icon, score: score(name, wanted) * weight };
}

/** The tag name asked for: without a leading "tag:" or "#". */
export function wantedName(text: string): string {
  return text.trim().replace(/^(tag:|#)/i, '').trim().toLocaleLowerCase();
}

export function hitsFor(data: Overview, text: string, limit: number): SearchHit[] {
  const wanted = wantedName(text);
  if (!wanted) return [];
  const has = (name: string) => name.toLocaleLowerCase().includes(wanted);
  // Names this device couldn't open are fallback words: nothing to find by.
  const mine = data.tags.filter((tag) => !tag.locked);
  const shared = data.shared.filter((tag) => !tag.locked);
  const auto = (data.auto ?? []).filter((rule) => rule.on && rule.tagId !== null && rule.count > 0);
  const hits: SearchHit[] = [
    ...mine.filter((tag) => has(tag.name)).map((tag) => hit(String(tag.id), tag.name, `/tags?tag=${tag.id}`, t('tags.rail.items', { count: total(tag.counts) }), 'tag', 1, wanted)),
    ...shared.filter((tag) => has(tag.name)).map((tag) => hit(String(tag.id), tag.name, `/tags?tag=${tag.id}`, t('tags.rail.from', { owner: tag.owner }), 'users', 0.9, wanted)),
    // Admin tags have names, not ids.
    ...data.abac.filter((tag) => has(tag.name)).map((tag) => hit(`abac:${tag.name}`, tag.name, `/tags?abac=${encodeURIComponent(tag.name)}`, t('tags.rail.abacSub'), 'shield', 0.8, wanted)),
    // Automatic tags: their translated name, or the fixed key ("tag:screenshot").
    ...auto
      .filter((rule) => has(t(`tags.auto.name.${rule.key}`)) || has(rule.key))
      .map((rule) => hit(String(rule.tagId), t(`tags.auto.name.${rule.key}`), `/tags?tag=${rule.tagId}`, t('tags.rail.auto'), 'sparkles', has(rule.key) ? 0.75 : 0.7, wanted)),
  ];
  hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return hits.slice(0, limit);
}

const provider: SearchProvider = {
  id: 'tags.tags',
  section: 'tags',
  label: 'tags.search.label',
  async search(_query, text, { limit }) {
    if (!wantedName(text)) return [];
    return hitsFor(await overview(), text, limit);
  },
};

export default provider;
