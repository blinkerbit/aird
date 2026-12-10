// Types for the old page's emoji catalog (aird/static/js/emoji-catalog.js),
// which emoji-data.ts here loads on demand. Each row is
// [emoji, English name, skin-tone variants?], grouped by category.
declare module '@legacy/emoji-catalog.js' {
  type EmojiRow = readonly [emoji: string, name: string, tones?: readonly string[]];
  export const EMOJI_GROUPS: ReadonlyArray<readonly [group: string, rows: readonly EmojiRow[]]>;
}
