// Tags as references: '#holiday' (docs/references-plan.md, "Signs"). The
// suggestions are your tags, the ones shared with you and the automatic ones
// that are on something (✦); a tag's token name is its name written as a
// token (tagTokenName: "Holiday plans" → #holiday-plans, "✦screenshot" →
// #screenshot). The peek shows its colour, how many things have it, who it's
// from, and "Open" for the tag's view in Tags.
//
// The overview (GET /api/next/tags) is read once a minute at most and shared
// by the suggestions and the peek.
import type { RefOption, ResolvedRef } from '@contracts/refs';
import type { RefKindDef } from '@contracts/refs';
import type { TagColor } from '@contracts/wire.generated';
import { tagTokenName } from '@lib/refs/parse';
import { t } from '@shell';
import { getOverview, total, type Overview, type TagCounts } from './data/api';

const FRESH_MS = 60_000;
/** What an automatic tag's stored name starts with (aird.db.user_tags.SYSTEM_MARK). */
export const AUTO_MARK = '✦';

let cached: { readonly at: number; readonly load: Promise<Overview> } | null = null;

export function tagOverview(): Promise<Overview> {
  if (!cached || Date.now() - cached.at > FRESH_MS) {
    const load = getOverview();
    cached = { at: Date.now(), load };
    load.catch(() => {
      cached = null;
    });
  }
  return cached.load;
}

/** Tests: read the overview again. */
export function forgetTagOverview(): void {
  cached = null;
}

/** One tag as the suggestions and the peek know it. */
export interface TagInfo {
  readonly id: number;
  /** As stored: "Holiday", or "✦screenshot" for an automatic tag. */
  readonly name: string;
  /** As shown: the name, or the automatic tag's translated name. */
  readonly title: string;
  readonly color: TagColor;
  readonly count: number;
  readonly counts: TagCounts | null;
  /** Someone else's tag, shared with you. */
  readonly owner?: string;
  /** An automatic tag's fixed key. */
  readonly autoKey?: string;
}

export function tagsOf(data: Overview): TagInfo[] {
  const auto = (data.auto ?? []).filter((rule) => rule.on && rule.tagId !== null);
  return [
    // A name this device couldn't open has no token to offer.
    ...data.tags.filter((tag) => !tag.locked).map((tag) => ({ id: tag.id, name: tag.name, title: tag.name, color: tag.color, count: total(tag.counts), counts: tag.counts })),
    ...data.shared.filter((tag) => !tag.locked).map((tag) => ({ id: tag.id, name: tag.name, title: tag.name, color: tag.color, count: total(tag.counts), counts: tag.counts, owner: tag.owner })),
    ...auto.map((rule) => ({
      id: rule.tagId ?? 0,
      name: `${AUTO_MARK}${rule.key}`,
      title: t(`tags.auto.name.${rule.key}`),
      color: rule.color,
      count: rule.count,
      counts: null,
      autoKey: rule.key,
    })),
  ].filter((tag, index, all) => all.findIndex((other) => other.id === tag.id) === index);
}

/** The automatic tag's key in a stored name ("✦screenshot" → "screenshot"), or ''. */
export function autoKeyOf(name: string): string {
  return name.startsWith(AUTO_MARK) ? name.slice(AUTO_MARK.length).replace(/ \d+$/, '') : '';
}

function score(tag: TagInfo, wanted: string): number {
  const token = tagTokenName(tag.name);
  const title = tag.title.toLocaleLowerCase();
  if (token === wanted || title === wanted) return 3;
  if (token.startsWith(wanted) || title.startsWith(wanted)) return 2;
  return 1;
}

export function tagOption(tag: TagInfo): RefOption {
  const count = t('tags.rail.items', { count: tag.count });
  let subtitle = count;
  if (tag.owner) subtitle = `${t('tags.rail.from', { owner: tag.owner })} · ${count}`;
  else if (tag.autoKey) subtitle = `${t('tags.rail.auto')} · ${count}`;
  return {
    kind: 'tag',
    id: String(tag.id),
    title: tag.title,
    subtitle,
    icon: tag.autoKey ? 'sparkles' : 'tag',
    name: tagTokenName(tag.name),
  };
}

/** Tags matching what was typed after '#' (all of them, most used first, for '#' alone). */
export function searchTags(data: Overview, typed: string, limit: number): RefOption[] {
  const wanted = tagTokenName(typed) || typed.trim().toLocaleLowerCase();
  const tags = tagsOf(data).filter((tag) => tagTokenName(tag.name) !== '');
  const found = wanted
    ? tags.filter((tag) => tagTokenName(tag.name).includes(wanted) || tag.title.toLocaleLowerCase().includes(wanted))
    : tags.filter((tag) => !tag.autoKey || tag.count > 0);
  return found
    .map((tag, index) => ({ tag, rank: wanted ? score(tag, wanted) : 0, index }))
    .sort((a, b) => b.rank - a.rank || (wanted ? a.index - b.index : b.tag.count - a.tag.count))
    .slice(0, limit)
    .map(({ tag }) => tagOption(tag));
}

export function tagHref(item: ResolvedRef): string {
  const id = item.entity?.id ?? '';
  return /^\d+$/.test(id) ? `/tags?tag=${id}` : (item.entity?.url ?? '/tags');
}

const tagKind: RefKindDef = {
  kind: 'tag',
  icon: 'tag',
  label: 'core.refs.kind.tag',
  search: async (typed, { limit }) => searchTags(await tagOverview(), typed, limit),
  name: (option) => Promise.resolve(option.name || tagTokenName(option.title)),
  peek: () => import('./refs-peek'),
  href: tagHref,
};

export default [tagKind] as readonly RefKindDef[];
