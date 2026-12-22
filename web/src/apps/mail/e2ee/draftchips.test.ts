// Chips in drafts saved to the server: an end-to-end item's chip (or one not
// looked up yet) is saved as its token and link only, never its opened title;
// a readable item's chip and a person keep theirs; the flag off changes
// nothing. The saved form reads back as a chip, and the title is opened
// again on the device when the draft is loaded.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRef } from '@contracts/refs';
import type * as ResolveModule from '@lib/refs/resolve';
import { primeRefs, resetRefCache } from '@lib/refs/resolve';
import { createEditor, type MailEditor } from '../compose/editor';

const world = vi.hoisted(() => ({ flag: true, resolved: [] as unknown[], opened: new Map<string, string>(), offline: false, asked: [] as unknown[] }));

vi.mock('./lib', () => ({ e2eeFlag: () => world.flag }));
vi.mock('@lib/refs/resolve', async (importOriginal) => {
  const real = await importOriginal<typeof ResolveModule>();
  return {
    ...real,
    ensureResolved: (tokens: unknown[]) => {
      world.asked.push(...tokens);
    },
    resolveNow: (tokens: unknown[]) => (world.offline ? Promise.reject(new Error('offline')) : Promise.resolve(tokens.map((_token, index) => world.resolved[index]))),
  };
});
vi.mock('@kit/ref', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  openTitle: (item: { title: string }) => Promise.resolve(world.opened.get(item.title) ?? item.title),
}));

const { draftHtml } = await import('./draftchips');
const { openedChipTitles } = await import('./hooks');

const SEALED = 'e2e1.3.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB';
const ref = (name: string, title: string): ResolvedRef => ({ kind: 'list', name, state: 'ok', canOpen: true, title });
const chip = (name: string, title: string) => `<span data-aird-ref="list:${name}" data-title="${title}" class="aird-chip" data-kind="list">$$ ${title}</span>`;
const person = '<span data-aird-ref="person:ana" data-title="Ana Silva" class="aird-chip" data-kind="person" data-email="ana@example.net">@Ana Silva</span>';

let editor: MailEditor | null = null;

beforeEach(() => {
  world.flag = true;
  world.resolved = [];
  world.opened = new Map();
  world.offline = false;
  world.asked = [];
  resetRefCache();
});
afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = '';
});

describe('saving a draft', () => {
  it('saves an end-to-end chip as its token and link only', () => {
    primeRefs([ref('plan-ab12', SEALED), ref('groceries-cd34', 'Groceries')]);
    const html = draftHtml(`<p>See ${chip('plan-ab12', 'Secret plan')} and ${chip('groceries-cd34', 'Groceries')}, ${person}</p>`)!;
    expect(html).not.toContain('Secret plan');
    expect(html).toContain(`<span data-aird-ref="list:plan-ab12" data-title="" class="aird-chip" data-kind="list"><a href="${location.origin}/r/list/plan-ab12">$$plan-ab12</a></span>`);
    expect(html).toContain(chip('groceries-cd34', 'Groceries'));
    expect(html).toContain('@Ana Silva');
    expect(world.asked).toEqual([]);
  });

  it("leaves out a title it doesn't know is readable yet, and looks it up for next time", () => {
    const html = draftHtml(`<p>${chip('new-ef56', 'Trip')}</p>`)!;
    expect(html).not.toContain('Trip');
    expect(world.asked).toEqual([{ kind: 'list', name: 'new-ef56' }]);
  });

  it('changes nothing with the flag off', () => {
    world.flag = false;
    const html = `<p>${chip('plan-ab12', 'Secret plan')}</p>`;
    expect(draftHtml(html)).toBe(html);
  });

  it('reads back as the same chip, without a title', () => {
    primeRefs([ref('plan-ab12', SEALED)]);
    const element = document.createElement('div');
    document.body.append(element);
    editor = createEditor({ element, html: draftHtml(`<p>${chip('plan-ab12', 'Secret plan')}</p>`)!, placeholder: 'Write', label: 'Message', dir: 'auto', spellcheck: true, lang: '', onChange: vi.fn(), onImage: () => Promise.resolve(null), onFiles: vi.fn(), onSubmit: vi.fn() });
    expect(editor.chips()).toEqual([{ kind: 'list', name: 'plan-ab12', title: '', email: '', target: '' }]);
    expect(editor.getText()).toBe('$$plan-ab12');
  });
});

describe('loading a draft', () => {
  it('opens the titles again on this device', async () => {
    primeRefs([ref('plan-ab12', SEALED)]);
    const saved = draftHtml(`<p>${chip('plan-ab12', 'Secret plan')} and ${chip('gone-zz99', 'Old')}</p>`)!;
    world.resolved = [ref('plan-ab12', SEALED), { kind: 'list', name: 'gone-zz99', state: 'gone', canOpen: false, title: '' }];
    world.opened.set(SEALED, 'Secret plan');
    const html = await openedChipTitles(saved);
    expect(html).toContain(chip('plan-ab12', 'Secret plan'));
    expect(html).toContain('<a href=');
    expect(html).toContain('$$gone-zz99');
  });

  it("keeps the token when this device can't open it, or is offline", async () => {
    const saved = draftHtml(`<p>${chip('plan-ab12', 'Secret plan')}</p>`)!;
    world.resolved = [ref('plan-ab12', SEALED)];
    world.opened.set(SEALED, '🔒');
    expect(await openedChipTitles(saved)).toBe(saved);
    world.offline = true;
    expect(await openedChipTitles(saved)).toBe(saved);
    world.flag = false;
    expect(await openedChipTitles(saved)).toBe(saved);
  });
});
