// The emoji catalog of the old picker (aird/static/js/emoji-catalog.js), loaded
// on demand so its ~80 KB stays in a chunk of its own until someone opens the
// emoji picker. Names are the catalog's English ones (search and spoken names).

export interface EmojiEntry {
  readonly emoji: string;
  readonly name: string;
  /** Skin-tone variants, light to dark; empty when the emoji has none. */
  readonly tones: readonly string[];
}

export interface EmojiGroup {
  /** The catalog's English group name, for example "Smileys & Emotion". */
  readonly name: string;
  readonly items: readonly EmojiEntry[];
}

let groups: Promise<readonly EmojiGroup[]> | null = null;

async function load(): Promise<readonly EmojiGroup[]> {
  const { EMOJI_GROUPS } = await import('@legacy/emoji-catalog.js');
  return EMOJI_GROUPS.map(([name, rows]) => ({
    name,
    items: rows.map(([emoji, label, tones]) => ({ emoji, name: label, tones: tones ?? [] })),
  }));
}

/** Every group of the catalog, loaded once (a failed load is tried again on the next call). */
export function loadEmojiGroups(): Promise<readonly EmojiGroup[]> {
  if (!groups) {
    const pending = load();
    groups = pending;
    pending.catch(() => {
      if (groups === pending) groups = null;
    });
  }
  return groups;
}
