import { describe, expect, it } from 'vitest';
import { buildItems, findCode, rowSpan, type BuildOptions, type RowFacts, type Slot } from './model';

const NOW = Date.UTC(2026, 11, 10, 12);

describe('findCode', () => {
  it('finds a one-time code, preferring six digits', () => {
    expect(findCode('Your code', 'Use 482913 to sign in', null, NOW)).toBe('482913');
    expect(findCode('Verification', 'Code 1234 or 123456 or 12345678', NOW, NOW)).toBe('123456');
    expect(findCode('Login', 'Enter 123 456 now', NOW, NOW)).toBe('123456');
    expect(findCode('OTP', 'Either 1234 or 12345678', NOW, NOW)).toBe('1234');
    expect(findCode('Your code for 2024', 'is 7788', NOW, NOW)).toBe('7788');
  });

  it('finds nothing in old mail, without code words, or in numbers that are not codes', () => {
    expect(findCode('Your code', '482913', NOW - 2 * 24 * 3600 * 1000, NOW)).toBeNull();
    expect(findCode('Invoice', 'Order 482913', NOW, NOW)).toBeNull();
    expect(findCode('Your code', 'Call +44 1234-567 or see 3.14159 and v1234', NOW, NOW)).toBeNull();
    expect(findCode('Your code', 'From 1999 to 2024', NOW, NOW)).toBeNull();
  });
});

describe('buildItems', () => {
  const DAY = 24 * 3600 * 1000;
  // Received: e1 today, e2 yesterday, e3 a fortnight ago, e4 in the summer; e2 is a conversation of three.
  const facts: Record<string, RowFacts> = {
    e1: { at: NOW - 3600_000, count: 1, members: ['e1'] },
    e2: { at: NOW - DAY, count: 3, members: ['e2a', 'e2b', 'e2'] },
    e3: { at: NOW - 15 * DAY, count: 1, members: ['e3'] },
    e4: { at: NOW - 150 * DAY, count: 1, members: ['e4'] },
  };
  const options = (patch: Partial<BuildOptions> = {}): BuildOptions => ({
    groupByDate: true,
    folded: new Set(),
    expanded: new Set(),
    facts: (_account, id) => facts[id] ?? null,
    label: (key) => key,
    now: NOW,
    timeZone: 'UTC',
    weekStart: 1,
    merge: false,
    ...patch,
  });
  const slot = (ids: readonly (string | undefined)[], total: number | null = ids.length, section: Slot['section'] = null): Slot => ({ section, account: 'a1', ids, total });
  /** Each item in a word or two: "# today", "row e1", "hole 3". */
  const describeItem = (item: ReturnType<typeof buildItems>[number]): string => {
    if (item.kind === 'header') return `# ${item.label}`;
    if (item.kind === 'hole') return `hole ${item.position}`;
    return `${item.kind} ${item.id}`;
  };
  const shape = (items: ReturnType<typeof buildItems>) => items.map(describeItem);

  it('groups rows by date, folds a group, and leaves holes for rows not loaded yet', () => {
    expect(shape(buildItems([slot(['e1', 'e2', 'e3', 'e4'], 6)], options()))).toEqual(['# today', 'row e1', '# yesterday', 'row e2', '# lastMonth', 'row e3', '# older', 'row e4', 'hole 4', 'hole 5']);
    const folded = buildItems([slot(['e1', 'e2'])], options({ folded: new Set(['group:yesterday']) }));
    expect(shape(folded)).toEqual(['# today', 'row e1', '# yesterday']);
    expect(shape(buildItems([slot(['e1', 'e2'])], options({ groupByDate: false })))).toEqual(['row e1', 'row e2']);
  });

  it('opens a conversation under its row, the last message marked', () => {
    const items = buildItems([slot(['e2'])], options({ groupByDate: false, expanded: new Set(['a1\ne2']) }));
    expect(shape(items)).toEqual(['row e2', 'member e2a', 'member e2b', 'member e2']);
    expect(items.map((item) => (item.kind === 'member' ? item.last : null))).toEqual([null, false, false, true]);
  });

  it('shows Pinned and Everything else only when Pinned has mail', () => {
    const empty = buildItems([slot([], 0, 'pinned'), slot(['e1', 'e3'], 2, 'rest')], options({ groupByDate: false }));
    expect(shape(empty)).toEqual(['row e1', 'row e3']);
    const pinned = buildItems([slot(['e3'], 1, 'pinned'), slot(['e1'], 1, 'rest')], options({ groupByDate: false }));
    expect(shape(pinned)).toEqual(['# pinned', 'row e3', '# rest', 'row e1']);
    expect(pinned[0]).toMatchObject({ kind: 'header', key: 'section:pinned:', count: 1, level: 'section' });
  });

  it('merges accounts newest first', () => {
    const items = buildItems([slot(['e3']), { ...slot(['e1']), account: 'a2' }], options({ groupByDate: false, merge: true }));
    expect(items.map((item) => (item.kind === 'row' ? `${item.account}/${item.id}` : item.kind))).toEqual(['a2/e1', 'a1/e3']);
  });

  it('heads each section with its count, skips empty ones, and calls the rest Updates after kinds of mail', () => {
    const items = buildItems(
      [slot([], 0, 'snoozed'), slot(['e3'], 1, 'invitations'), slot([], 0, 'bills'), slot(['e1', 'e4'], 2, 'newsletters'), slot(['e2'], 1, 'rest')],
      options({ groupByDate: false }),
    );
    expect(shape(items)).toEqual(['# invitations', 'row e3', '# newsletters', 'row e1', 'row e4', '# updates', 'row e2']);
    expect(items.filter((item) => item.kind === 'header').map((item) => (item.kind === 'header' ? [item.section, item.count] : null))).toEqual([
      ['invitations', 1],
      ['newsletters', 2],
      ['rest', 1],
    ]);
    // A folded section keeps its heading and hides its rows.
    const folded = buildItems([slot(['e3'], 1, 'invitations'), slot(['e2'], 1, 'rest')], options({ groupByDate: false, folded: new Set(['section:invitations:']) }));
    expect(shape(folded)).toEqual(['# invitations', '# updates', 'row e2']);
  });

  it('groups by date within each section, keyed by the section', () => {
    const items = buildItems([slot(['e1'], 1, 'pinned'), slot(['e2', 'e1'], 2, 'rest')], options());
    expect(shape(items)).toEqual(['# pinned', '# today', 'row e1', '# rest', '# yesterday', 'row e2', '# today', 'row e1']);
    expect(items.filter((item) => item.kind === 'header').map((item) => item.key)).toEqual([
      'section:pinned:',
      'section:pinned:group:today',
      'section:rest:',
      'section:rest:group:yesterday',
      'section:rest:group:today',
    ]);
  });

  it('merges accounts section by section, holes keyed apart', () => {
    const a2 = (ids: readonly string[], total: number, section: Slot['section']): Slot => ({ ...slot(ids, total, section), account: 'a2' });
    const items = buildItems([slot(['e3'], 2, 'pinned'), a2(['e1'], 1, 'pinned'), slot(['e4'], 1, 'rest'), a2(['e2'], 2, 'rest')], options({ groupByDate: false, merge: true }));
    expect(items.map((item) => (item.kind === 'row' ? `${item.account}/${item.id}` : describeItem(item)))).toEqual(['# pinned', 'a2/e1', 'a1/e3', 'hole 2', '# rest', 'a2/e2', 'a1/e4', 'hole 2']);
    const holes = items.filter((item) => item.kind === 'hole').map((item) => item.key);
    expect(new Set(holes).size).toBe(holes.length);
    expect(items.every((item) => item.kind !== 'row' || item.slot === -1)).toBe(true);
  });

  it('counts where the rows on screen sit among all the rows: 1–50 of 1,234', () => {
    const items = buildItems([slot(['e1', 'e2', 'e3'], 5)], options());
    // # today, row e1, # yesterday, row e2, # lastMonth, row e3, hole 3, hole 4
    expect(rowSpan(items, 0, 3)).toEqual({ from: 1, to: 2 });
    expect(rowSpan(items, 4, 7)).toEqual({ from: 3, to: 5 });
    expect(rowSpan(items, 0, 0)).toBeNull();
    expect(rowSpan([], 0, 10)).toBeNull();
  });
});
