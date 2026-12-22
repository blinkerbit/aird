// What a chip says: its title, its live state ("3 of 8", "Live now",
// "Closed", "Moved to Fri"), and the full label screen readers hear
// ("List Groceries, 3 of 8 done").
import type { RefKind, RefKindDef, RefToken, ResolvedRef } from '@contracts/refs';
import type { MessageKey } from '@contracts/ui';
import { currentLanguage, t } from '@lib/i18n';
import { KIND_SECTION } from '@lib/refs/registry';
import type { RefEntry } from '@lib/refs/resolve';

export type ChipState = 'loading' | 'ok' | 'gone' | 'hidden' | 'off' | 'plain';

export interface ChipView {
  readonly state: ChipState;
  /** What the chip shows. */
  readonly text: string;
  /** The live part, shown after the title. */
  readonly live: string | null;
  /** A meeting happening now (the soft pulse). */
  readonly liveNow: boolean;
  /** The full spoken label. */
  readonly label: string;
}

export function kindName(kind: RefKind, def?: Pick<RefKindDef, 'label'> | null): string {
  return def ? t(def.label) : t(`core.refs.kind.${kind}` as MessageKey);
}

/** The section's name for "Go to Lists" and "Lists is turned off for you". */
export function sectionName(kind: RefKind): string | null {
  const id = KIND_SECTION[kind];
  return id ? t(`${id}.title` as MessageKey) : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function weekday(value: unknown): string | null {
  let at = Number.NaN;
  if (typeof value === 'number') at = value;
  else if (typeof value === 'string') {
    // A date alone (an all-day event) is that day where you are, not midnight in London.
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    at = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime() : Date.parse(value);
  }
  if (!Number.isFinite(at)) return null;
  try {
    return new Intl.DateTimeFormat(currentLanguage(), { weekday: 'short' }).format(new Date(at));
  } catch {
    return null;
  }
}

/** The live part of a chip, from the resolver's `live` (lists, polls, meetings, events). */
export function liveText(item: ResolvedRef | null): { text: string | null; spoken: string | null; now: boolean } {
  const live = item?.state === 'ok' ? item.live : undefined;
  if (!live) return { text: null, spoken: null, now: false };
  if (item?.kind === 'list' || item?.kind === 'line') {
    const done = num(live.done);
    const total = num(live.total);
    if (done === null || total === null || total <= 0) return { text: null, spoken: null, now: false };
    const all = done >= total;
    return {
      text: all ? t('core.refs.live.allDone', { total }) : t('core.refs.live.progress', { done, total }),
      spoken: t('core.refs.live.progressSpoken', { done: Math.min(done, total), total }),
      now: false,
    };
  }
  if (item?.kind === 'poll' && live.closed === true) {
    const text = t('core.refs.live.closed');
    return { text, spoken: text, now: false };
  }
  if (item?.kind === 'meet' && live.live === true) {
    const text = t('core.refs.live.now');
    return { text, spoken: text, now: true };
  }
  if (item?.kind === 'event' && live.moved === true) {
    const day = weekday(live.start);
    const text = day ? t('core.refs.live.moved', { day }) : null;
    return { text, spoken: text, now: false };
  }
  return { text: null, spoken: null, now: false };
}

/** What a deleted item's chip says: "Deleted list", "Lakshmi (no longer on Aird)". */
export function goneText(kind: RefKind, title: string): string {
  if ((kind === 'person' || kind === 'contact') && title) return t('core.refs.gone.personNamed', { name: title });
  return t(`core.refs.gone.${kind}` as MessageKey);
}

function shown(kind: RefKind, title: string): string {
  return kind === 'person' || kind === 'contact' ? `@${title}` : title;
}

/** Everything a chip needs to draw itself. */
export function chipView(token: RefToken & { readonly raw?: string }, entry: RefEntry, def: Pick<RefKindDef, 'label'> | null | undefined, offSection: MessageKey | null): ChipView {
  const raw = token.raw ?? `${token.kind}:${token.name}`;
  const kind = kindName(token.kind, def);
  if (offSection) {
    return { state: 'off', text: raw, live: null, liveNow: false, label: t('core.refs.off', { section: t(offSection) }) };
  }
  const item = entry.value;
  if (!item) {
    return { state: 'loading', text: raw, live: null, liveNow: false, label: entry.offline ? t('core.refs.offline') : raw };
  }
  const title = item.title.trim();
  if (item.state === 'gone') {
    const text = goneText(token.kind, title);
    return { state: 'gone', text, live: null, liveNow: false, label: text };
  }
  if (item.state === 'hidden' || !item.canOpen) {
    // Nothing known even to the writer: it reads as the text it is.
    if (!title) return { state: 'plain', text: raw, live: null, liveNow: false, label: raw };
    return { state: 'hidden', text: shown(token.kind, title), live: null, liveNow: false, label: t('core.refs.chipLocked', { kind, title }) };
  }
  const live = liveText(item);
  const text = shown(token.kind, title || token.name);
  const label = live.spoken ? t('core.refs.chipLabelLive', { kind, title: title || token.name, state: live.spoken }) : t('core.refs.chipLabel', { kind, title: title || token.name });
  return { state: 'ok', text, live: live.text, liveNow: live.now, label };
}
