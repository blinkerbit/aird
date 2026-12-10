// Calendar colours. Other clients store CSS colours on calendars and events;
// the app shows them as the nearest tag colour, so text keeps its contrast in
// every theme (no raw colours in the UI).
import type { TagColor } from '@contracts/wire.generated';
import { colorFor, TAG_COLORS } from '@kit/tokens';

/** Hue (degrees) of each tag colour, matching Tailwind's -500 shades. */
const HUES: readonly [TagColor, number][] = [
  ['red', 0],
  ['orange', 25],
  ['amber', 40],
  ['yellow', 50],
  ['lime', 80],
  ['green', 140],
  ['teal', 172],
  ['cyan', 190],
  ['blue', 217],
  ['indigo', 239],
  ['violet', 258],
  ['purple', 271],
  ['pink', 330],
  ['rose', 350],
];

const CSS_NAMES: Readonly<Record<TagColor, string>> = {
  neutral: 'gray',
  red: 'red',
  orange: 'orange',
  amber: 'goldenrod',
  yellow: 'gold',
  lime: 'limegreen',
  green: 'green',
  teal: 'teal',
  cyan: 'darkturquoise',
  blue: 'royalblue',
  indigo: 'indigo',
  violet: 'blueviolet',
  purple: 'purple',
  pink: 'hotpink',
  rose: 'crimson',
};

function rgbOf(value: string): [number, number, number] | null {
  const text = value.trim().toLowerCase();
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(text);
  if (hex?.[1]) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return [Number.parseInt(digits.slice(0, 2), 16), Number.parseInt(digits.slice(2, 4), 16), Number.parseInt(digits.slice(4, 6), 16)];
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(text);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

function hueSat(r: number, g: number, b: number): { hue: number; sat: number } {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const delta = max - min;
  if (delta === 0) return { hue: 0, sat: 0 };
  let hue: number;
  if (max === r / 255) hue = ((g - b) / 255 / delta) % 6;
  else if (max === g / 255) hue = (b - r) / 255 / delta + 2;
  else hue = (r - g) / 255 / delta + 4;
  hue = (hue * 60 + 360) % 360;
  const light = (max + min) / 2;
  const sat = delta / (1 - Math.abs(2 * light - 1));
  return { hue, sat };
}

/** The tag colour for a stored colour (a tag name, hex or rgb()), or null when there is none. */
export function toneOf(color: string | null | undefined): TagColor | null {
  if (!color) return null;
  const name = color.trim().toLowerCase();
  if ((TAG_COLORS as readonly string[]).includes(name)) return name as TagColor;
  const named = (Object.entries(CSS_NAMES) as [TagColor, string][]).find(([, css]) => css === name);
  if (named) return named[0];
  if (name === 'grey' || name === 'silver' || name === 'black' || name === 'white') return 'neutral';
  const rgb = rgbOf(name);
  if (!rgb) return null;
  const { hue, sat } = hueSat(...rgb);
  if (sat < 0.15) return 'neutral';
  let best: TagColor = 'blue';
  let bestDistance = 361;
  for (const [tone, h] of HUES) {
    const distance = Math.min(Math.abs(hue - h), 360 - Math.abs(hue - h));
    if (distance < bestDistance) {
      best = tone;
      bestDistance = distance;
    }
  }
  return best;
}

/** A calendar's colour: my own choice, else the calendar's, else one picked from its id. */
export function calendarTone(calendarId: string, stored: string | null | undefined, mine: Readonly<Record<string, string>> | undefined): TagColor {
  return toneOf(mine?.[calendarId]) ?? toneOf(stored) ?? colorFor(calendarId);
}


/** A CSS colour name for a tag colour, stored on calendars and events (what other apps read). */
export function cssColor(color: TagColor): string {
  return CSS_NAMES[color];
}
