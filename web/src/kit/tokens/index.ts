// Token names the kit and sections share. Colours themselves live in CSS
// (src/themes.css, web/src/styles/tokens.css, web/src/kit/kit.css); this file
// only names them, so components never hard-code a colour.
import type { TagColor } from '@contracts/wire.generated';

export type { TagColor } from '@contracts/wire.generated';

/** Every tag colour, in picker order. */
export const TAG_COLORS: readonly TagColor[] = [
  'neutral',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'indigo',
  'violet',
  'purple',
  'pink',
  'rose',
];

/** Class that tints an element with a tag colour (background, text and border). */
export function toneClass(color: TagColor): string {
  return `kit-tone-${color}`;
}

/** A stable colour for a name or address, for avatars without a picture. */
export function colorFor(seed: string): TagColor {
  // FNV-1a: tiny, stable across sessions and browsers.
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index++) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const colours = TAG_COLORS.slice(1); // never neutral
  return colours[(hash >>> 0) % colours.length] ?? 'blue';
}

/** The current value of a CSS custom property on the root element. */
export function cssToken(name: `--${string}`): string {
  if (typeof document === 'undefined') return '';
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Aird's themes (src/themes.css), shared with the old UI; the names are stored in settings and the aird_theme cookie. */
export const THEMES = [
  { id: 'light', dark: false },
  { id: 'dark', dark: true },
  { id: 'neon', dark: true },
  { id: 'neonlight', dark: false },
  { id: 'midnight', dark: true },
  { id: 'nord', dark: false },
  { id: 'dracula', dark: true },
  { id: 'cyberpunk', dark: false },
  { id: 'retro', dark: false },
  { id: 'autumn', dark: false },
  { id: 'rainbow', dark: true },
  { id: 'lumen', dark: false },
  { id: 'superviolet', dark: true },
  { id: 'supervioletlight', dark: false },
  { id: 'glass', dark: false },
  { id: 'glassdark', dark: true },
  { id: 'optic', dark: false },
  { id: 'opticdark', dark: true },
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];
