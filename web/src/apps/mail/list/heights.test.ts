// The list's row heights are said three times: MailRow.tsx (HEIGHTS), MailGrid.tsx
// (headings and conversation members) and mail.css ("Rows"). The virtual list
// places rows by the numbers, the page draws them by the CSS: they must agree.
import { describe, expect, it } from 'vitest';
import type { Density, RowShape } from '../settings/defs';
import { HEADER_HEIGHT, MEMBER_HEIGHT } from './MailGrid';
import { rowHeight } from './MailRow';

// web/tsconfig.json leaves out Node's types, so the modules are loaded untyped and described here.
const load = (name: string): Promise<unknown> => import(/* @vite-ignore */ name);
const fs = (await load('node:fs')) as { readFileSync(path: string, encoding: 'utf8'): string };
const url = (await load('node:url')) as { fileURLToPath(href: string): string };
const path = (await load('node:path')) as { dirname(path: string): string; join(...parts: string[]): string };
const CSS = fs.readFileSync(path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..', 'mail.css'), 'utf8');

const DENSITIES: readonly Density[] = ['xcompact', 'compact', 'regular', 'nopics', 'comfortable'];

/** A block's own declarations, its nested blocks left out. */
function topLevel(body: string): string {
  let depth = 0;
  let own = '';
  for (const char of body) {
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (depth === 0) own += char;
  }
  return own;
}

/** The rule for a selector: its own declarations, and its nested [data-density] blocks. */
function rule(selector: string): { own: string; density: (name: Density) => string | null } {
  const start = CSS.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no rule for ${selector}`);
  let depth = 0;
  let end = start;
  for (let at = CSS.indexOf('{', start); at < CSS.length; at += 1) {
    if (CSS[at] === '{') depth += 1;
    else if (CSS[at] === '}' && --depth === 0) {
      end = at;
      break;
    }
  }
  const body = CSS.slice(CSS.indexOf('{', start) + 1, end);
  return {
    own: topLevel(body),
    density: (name) => new RegExp(`&\\[data-density='${name}'\\]\\s*\\{([^}]*)\\}`).exec(body)?.[1] ?? null,
  };
}

const height = (block: string | null): number | null => {
  const match = /(?:^|[;\s])height:\s*(\d+)px/.exec(block ?? '');
  return match ? Number(match[1]) : null;
};

/** The height mail.css gives a shape at a density (its own height when the density doesn't change it). */
function cssHeight(selector: string, density: Density): number | null {
  const found = rule(selector);
  return height(found.density(density)) ?? height(found.own);
}

describe('row heights', () => {
  it.each(DENSITIES)('agree for %s rows', (density) => {
    expect(cssHeight('.mail-row-stacked', density)).toBe(rowHeight('stacked', density));
    for (const shape of ['oneline', 'columns'] as const satisfies readonly RowShape[]) expect(cssHeight('.mail-row-line', density)).toBe(rowHeight(shape, density));
  });

  it('agree for headings and conversation members', () => {
    expect(height(rule('.mail-grid-header').own)).toBe(HEADER_HEIGHT);
    expect(height(rule('.mail-row-member > .mail-row-content > .mail-row-body').own)).toBe(MEMBER_HEIGHT);
  });

  it('agree for rows still loading', () => {
    const pane = rule('.mail-list-pane');
    const value = (block: string | null, name: string) => Number(new RegExp(`--${name}:\\s*(\\d+)px`).exec(block ?? '')?.[1] ?? Number.NaN);
    for (const density of DENSITIES) {
      const own = pane.density(density);
      expect(Number.isNaN(value(own, 'mail-stacked-h')) ? value(pane.own, 'mail-stacked-h') : value(own, 'mail-stacked-h')).toBe(rowHeight('stacked', density));
      expect(Number.isNaN(value(own, 'mail-line-h')) ? value(pane.own, 'mail-line-h') : value(own, 'mail-line-h')).toBe(rowHeight('oneline', density));
    }
  });
});
