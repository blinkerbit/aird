// Tags as Mail shows them: a colour (a palette name or a hex value the person
// typed), a mark with the tag's first letter so tags differ by more than
// colour, and the tags as a tree ("Work/Projects" sits under "Work").
import type { TagColor } from '@contracts/wire.generated';
import { cx } from '@kit/cx';
import { colorFor, TAG_COLORS, toneClass } from '@kit/tokens';
import type { MailTagDef } from '../settings/defs';

const HEX = /^#([0-9a-f]{6})$/i;

export const isHexColor = (value: string): boolean => HEX.test(value.trim());

const isPalette = (value: string): value is TagColor => (TAG_COLORS as readonly string[]).includes(value);

/** The palette's hues (degrees), for the nearest palette colour to a hex value. */
const HUES: readonly (readonly [TagColor, number])[] = [
  ['red', 0],
  ['orange', 25],
  ['amber', 38],
  ['yellow', 48],
  ['lime', 84],
  ['green', 142],
  ['teal', 173],
  ['cyan', 189],
  ['blue', 217],
  ['indigo', 239],
  ['violet', 258],
  ['purple', 271],
  ['pink', 330],
  ['rose', 350],
];

/** Hue (degrees), saturation and lightness (0..1) of a hex colour. */
export function hexToHsl(hex: string): { h: number; s: number; l: number } | null {
  const match = HEX.exec(hex.trim());
  if (!match?.[1]) return null;
  const value = Number.parseInt(match[1], 16);
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((part) => part / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

/** The palette colour closest to a hex value (grey for greys). */
export function nearestTone(hex: string): TagColor {
  const hsl = hexToHsl(hex);
  if (!hsl || hsl.s < 0.15 || hsl.l < 0.08 || hsl.l > 0.94) return 'neutral';
  let best: TagColor = 'blue';
  let distance = Infinity;
  for (const [color, hue] of HUES) {
    const apart = Math.min(Math.abs(hsl.h - hue), 360 - Math.abs(hsl.h - hue));
    if (apart < distance) {
      distance = apart;
      best = color;
    }
  }
  return best;
}

/** The palette colour nearest to a hex colour; null for anything else. */
export function hexTone(color: string): TagColor | null {
  return isHexColor(color) ? nearestTone(color) : null;
}

/** The palette colour a tag shows as where only the palette can be used. */
export function tagColor(def: Pick<MailTagDef, 'keyword' | 'color'>): TagColor {
  if (isPalette(def.color)) return def.color;
  return isHexColor(def.color) ? nearestTone(def.color) : colorFor(def.keyword);
}

/** Class and style that tint an element with a tag's own colour (hex ones exactly). */
export function tagTone(def: Pick<MailTagDef, 'keyword' | 'color'>): { readonly class: string; readonly style?: string } {
  const tone = toneClass(tagColor(def));
  return isHexColor(def.color) ? { class: tone, style: `--tone: ${def.color.trim()}` } : { class: tone };
}

/** The last part of a nested name: "Projects" for "Work/Projects". */
export function leafName(name: string): string {
  const parts = name.split('/').map((part) => part.trim()).filter(Boolean);
  return parts.at(-1) ?? name;
}

/** The letter a tag's mark shows. */
export function tagLetter(name: string): string {
  return Array.from(leafName(name).trim())[0]?.toLocaleUpperCase() ?? '?';
}

/** A tag's colour with its first letter on it, so tags differ by more than colour. */
export function TagMark({ tag, size = 'sm', class: className }: Readonly<{ tag: Pick<MailTagDef, 'keyword' | 'name' | 'color'>; size?: 'sm' | 'md'; class?: string }>) {
  const tone = tagTone(tag);
  return (
    <span class={cx('mail-tag-mark', size === 'md' && 'mail-tag-mark-md', tone.class, className)} style={tone.style} aria-hidden="true">
      {tagLetter(tag.name)}
    </span>
  );
}

export interface TagNode {
  /** "Work/Projects": unique in the tree. */
  readonly path: string;
  /** "Projects". */
  readonly name: string;
  /** The tag itself; null for a parent no tag is named after ("Work" when only "Work/Projects" exists). */
  readonly def: MailTagDef | null;
  readonly children: readonly TagNode[];
}

interface Building {
  path: string;
  name: string;
  def: MailTagDef | null;
  children: Building[];
}

/** Tags as a tree by the "/" in their names, in the order they are listed. */
export function tagTree(defs: readonly MailTagDef[]): TagNode[] {
  const roots: Building[] = [];
  const byPath = new Map<string, Building>();
  for (const def of defs) {
    const parts = def.name.split('/').map((part) => part.trim()).filter(Boolean);
    if (!parts.length) parts.push(def.name);
    let siblings = roots;
    let path = '';
    parts.forEach((part, index) => {
      path = path ? `${path}/${part}` : part;
      const key = path.toLowerCase();
      let node = byPath.get(key);
      const last = index === parts.length - 1;
      if (!node || (last && node.def)) {
        // A second tag with the same name keeps its own row.
        node = { path: node ? `${path}\u0000${def.keyword}` : path, name: part, def: null, children: [] };
        byPath.set(node.path === path ? key : node.path, node);
        siblings.push(node);
      }
      if (last) node.def = def;
      siblings = node.children;
    });
  }
  return roots;
}

/** Every node of a tag tree, parents first. */
export function flattenTags(nodes: readonly TagNode[]): TagNode[] {
  return nodes.flatMap((node) => [node, ...flattenTags(node.children)]);
}

/** Keywords of a node and every tag under it. */
export function keywordsUnder(node: TagNode): string[] {
  return flattenTags([node]).flatMap((item) => (item.def ? [item.def.keyword] : []));
}
