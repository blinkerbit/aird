// Emoji picker data: recents (the old page's storage key and size, so they
// carry over), search, and each category's tab icon and name.
import type { MessageKey } from '@contracts/ui';
import type { EmojiEntry, EmojiGroup } from '@lib/legacy/chat/emoji-data';
import { readRaw, writeRaw } from '@lib/storage';
import { t } from '@shell';

export const RECENT_KEY = 'aird.emoji.recent';
export const RECENT_MAX = 32;
export const SEARCH_MAX = 240;
/** Shown under Recent until the person has picked something. */
export const DEFAULT_RECENT: readonly string[] = ['😀', '😂', '❤️', '👍', '🎉', '🔥', '🙏', '✨'];
export const RECENT_TAB = 'recent';

const GROUPS: Readonly<Record<string, { readonly icon: string; readonly key: MessageKey }>> = {
  [RECENT_TAB]: { icon: '🕘', key: 'chat.picker.emojiGroupRecent' },
  'Smileys & Emotion': { icon: '😀', key: 'chat.picker.emojiGroupSmileys' },
  'People & Body': { icon: '👋', key: 'chat.picker.emojiGroupPeople' },
  'Animals & Nature': { icon: '🐻', key: 'chat.picker.emojiGroupNature' },
  'Food & Drink': { icon: '🍔', key: 'chat.picker.emojiGroupFood' },
  'Travel & Places': { icon: '✈️', key: 'chat.picker.emojiGroupTravel' },
  Activities: { icon: '⚽', key: 'chat.picker.emojiGroupActivities' },
  Objects: { icon: '💡', key: 'chat.picker.emojiGroupObjects' },
  Symbols: { icon: '❤️', key: 'chat.picker.emojiGroupSymbols' },
  Flags: { icon: '🏳️', key: 'chat.picker.emojiGroupFlags' },
};

const TONE_KEYS: readonly MessageKey[] = [
  'chat.picker.emojiToneLight',
  'chat.picker.emojiToneMediumLight',
  'chat.picker.emojiToneMedium',
  'chat.picker.emojiToneMediumDark',
  'chat.picker.emojiToneDark',
];

/** The tab icon of a group (or of the Recent tab). */
export function groupIcon(name: string): string {
  return GROUPS[name]?.icon ?? name.slice(0, 2);
}

/** The translated name of a group, or the catalog's own name for one this list doesn't know. */
export function groupLabel(name: string): string {
  const meta = GROUPS[name];
  return meta ? t(meta.key) : name;
}

/** Spoken name of skin-tone variant `index` (light to dark); index -1 is the default yellow. */
export function toneLabel(name: string, index: number): string {
  const key = TONE_KEYS[index];
  return t('chat.picker.emojiToneNamed', { name, tone: key ? t(key) : t('chat.picker.emojiToneDefault') });
}

/** Recently picked emoji, newest first (at most 32). */
export function recentEmoji(): string[] {
  const raw = readRaw(RECENT_KEY);
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter((e): e is string => typeof e === 'string' && e.length > 0).slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

/** Put `emoji` first in the recents and save them. */
export function rememberEmoji(emoji: string): string[] {
  const next = [emoji, ...recentEmoji().filter((e) => e !== emoji)].slice(0, RECENT_MAX);
  writeRaw(RECENT_KEY, JSON.stringify(next));
  return next;
}

/** Every emoji by its character, skin-tone variants included (named like their base). */
export function emojiIndex(groups: readonly EmojiGroup[]): Map<string, EmojiEntry> {
  const index = new Map<string, EmojiEntry>();
  for (const group of groups) {
    for (const entry of group.items) {
      index.set(entry.emoji, entry);
      for (const tone of entry.tones) index.set(tone, { emoji: tone, name: entry.name, tones: [] });
    }
  }
  return index;
}

/** Entries for a list of emoji characters; ones the catalog lacks are named by themselves. */
export function entriesFor(emoji: readonly string[], index: ReadonlyMap<string, EmojiEntry>): EmojiEntry[] {
  return emoji.map((e) => index.get(e) ?? { emoji: e, name: e, tones: [] });
}

/** Emoji whose name holds every word of the query (or that are the query), at most 240. */
export function searchEmoji(groups: readonly EmojiGroup[], query: string, limit: number = SEARCH_MAX): EmojiEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/);
  const found: EmojiEntry[] = [];
  for (const entry of groups.flatMap((g) => g.items)) {
    const name = entry.name.toLowerCase();
    if (entry.emoji === q || words.every((w) => name.includes(w))) found.push(entry);
    if (found.length >= limit) break;
  }
  return found;
}
