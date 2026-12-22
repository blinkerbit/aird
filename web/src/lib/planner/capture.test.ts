import { describe, expect, it } from 'vitest';
import type { CaptureOptions, CapturePart } from './capture';
import { capture, captureFields, partKey, rest } from './capture';
import { describeRule, firstDay, readRule, repeatChoices, ruleText } from './repeat';

// Tuesday 22 December 2026, 10:00 UTC (and the Friday of that week).
const TUE = Date.UTC(2026, 11, 22, 10, 0);
const FRI = Date.UTC(2026, 11, 25, 10, 0);
const PEOPLE = [
  { username: 'ben', name: 'Ben Smith' },
  { username: 'ana', name: 'Ana Silva' },
];
const BASE: CaptureOptions = { now: TUE, zone: 'UTC', locale: 'en-GB', people: PEOPLE };

/** A part in short: "due 2026-12-25 17:00", "repeat FREQ=DAILY", "person ben". */
function brief(part: CapturePart): string {
  switch (part.kind) {
    case 'due':
    case 'start':
      return [part.kind, part.value.date, part.value.time].filter(Boolean).join(' ');
    case 'repeat':
      return `repeat ${part.value.rule}`;
    default:
      return `${part.kind} ${part.value}`;
  }
}

function read(text: string, options: Partial<CaptureOptions> = {}) {
  const found = capture(text, { ...BASE, ...options });
  return { text: found.text, parts: found.parts.map(brief) };
}

// [typed, the text left, the parts read]
const PHRASES: readonly (readonly [string, string, readonly string[]])[] = [
  // Due days
  ['call vendor fri 5pm @ben !high', 'call vendor', ['due 2026-12-25 17:00', 'person ben', 'priority high']],
  ['water plants tomorrow', 'water plants', ['due 2026-12-23']],
  ['pay rent in 3 days', 'pay rent', ['due 2026-12-25']],
  ['review next fri', 'review', ['due 2027-01-01']],
  ['renew passport 9 dec', 'renew passport', ['due 2027-12-09']],
  ['renew passport dec 9th', 'renew passport', ['due 2027-12-09']],
  ['report end of week', 'report', ['due 2026-12-25']],
  ['lunch noon', 'lunch', ['due 2026-12-22 12:00']],
  ['meet at 5', 'meet', ['due 2026-12-22 17:00']],
  ['meet at 11', 'meet', ['due 2026-12-22 11:00']],
  ['call at 9pm tomorrow', 'call', ['due 2026-12-23 21:00']],
  ['submit by friday 5:30 pm', 'submit', ['due 2026-12-25 17:30']],
  ['dentist 9 dec 2027 at 3pm', 'dentist', ['due 2027-12-09 15:00']],
  ['pay on the 15th', 'pay', ['due 2027-01-15']],
  ['review the 3rd of march', 'review', ['due 2027-03-03']],
  ['plan March 3', 'plan', ['due 2027-03-03']],
  ['run tomorrow morning', 'run', ['due 2026-12-23 09:00']],
  ['movie tonight', 'movie', ['due 2026-12-22 20:00']],
  ['report eod', 'report', ['due 2026-12-22 17:00']],
  ['draft by eow', 'draft', ['due 2026-12-25']],
  ['invoice end of month', 'invoice', ['due 2026-12-31']],
  ['plan next week', 'plan', ['due 2026-12-28']],
  ['budget next month', 'budget', ['due 2027-01-01']],
  ['hike this weekend', 'hike', ['due 2026-12-26']],
  ['check in 2 hours', 'check', ['due 2026-12-22 12:00']],
  ['follow up in a week', 'follow up', ['due 2026-12-29']],
  ['mail in 1 month', 'mail', ['due 2027-01-22']],
  ['backup midnight', 'backup', ['due 2026-12-23 00:00']],
  ['call 10am', 'call', ['due 2026-12-23 10:00']],
  ['call 5 pm', 'call', ['due 2026-12-22 17:00']],
  ['send by 3pm fri', 'send', ['due 2026-12-25 15:00']],
  ['deadline 2026-12-30', 'deadline', ['due 2026-12-30']],
  ['file due today 5pm', 'file', ['due 2026-12-22 17:00']],
  ['call mon', 'call', ['due 2026-12-28']],
  ['lunch on wed', 'lunch', ['due 2026-12-23']],
  ['brunch sat 10am', 'brunch', ['due 2026-12-26 10:00']],
  ['gift by 24.12', 'gift', ['due 2026-12-24']],
  ['call ben, tomorrow', 'call ben', ['due 2026-12-23']],
  ['tomorrow, call ben', 'call ben', ['due 2026-12-23']],
  ['Lunch (tomorrow)', 'Lunch', ['due 2026-12-23']],
  ['ask tomorrow or fri', 'ask or fri', ['due 2026-12-23']],
  // Start days
  ['standup from mon', 'standup', ['start 2026-12-28']],
  ['trip from fri to mon', 'trip', ['start 2026-12-25', 'due 2026-12-28']],
  ['course starting next mon', 'course', ['start 2026-12-28']],
  // Repeats
  ['gym every monday', 'gym', ['repeat FREQ=WEEKLY;BYDAY=MO']],
  ['sync every 2 weeks', 'sync', ['repeat FREQ=WEEKLY;INTERVAL=2']],
  ['water daily', 'water', ['repeat FREQ=DAILY']],
  ['payroll every last fri', 'payroll', ['repeat FREQ=MONTHLY;BYDAY=-1FR']],
  ['sync every other week', 'sync', ['repeat FREQ=WEEKLY;INTERVAL=2']],
  ['standup every weekday 9am', 'standup', ['repeat FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'due 2026-12-23 09:00']],
  ['review every first monday of the month', 'review', ['repeat FREQ=MONTHLY;BYDAY=1MO']],
  ['rent every 15th', 'rent', ['repeat FREQ=MONTHLY;BYMONTHDAY=15']],
  ['close books every last day', 'close books', ['repeat FREQ=MONTHLY;BYMONTHDAY=-1']],
  ['gym every mon and thu', 'gym', ['repeat FREQ=WEEKLY;BYDAY=MO,TH']],
  ['gym on mondays', 'gym', ['repeat FREQ=WEEKLY;BYDAY=MO']],
  ['standup every monday at 9am', 'standup', ['repeat FREQ=WEEKLY;BYDAY=MO', 'due 2026-12-28 09:00']],
  ['lunch every day at noon', 'lunch', ['repeat FREQ=DAILY', 'due 2026-12-22 12:00']],
  ['yearly review', 'review', ['repeat FREQ=YEARLY']],
  ['plants every wed', 'plants', ['repeat FREQ=WEEKLY;BYDAY=WE']],
  // People, priority, tags
  ['#errands milk !low', 'milk', ['label errands', 'priority low']],
  ['!urgent fix login', 'fix login', ['priority urgent']],
  ['!1 thing', 'thing', ['priority urgent']],
  ['@Ben hi', 'hi', ['person ben']],
  ['ask @ana and @ben', 'ask and', ['person ana', 'person ben']],
  ['#work #work twice', '#work twice', ['label work']],
  // Words that stay words
  ['Ask May about it', 'Ask May about it', []],
  ['march', 'march', []],
  ['sat down with ben', 'sat down with ben', []],
  ['sun cream', 'sun cream', []],
  ['wed', 'wed', []],
  ['buy 1/2 cup flour', 'buy 1/2 cup flour', []],
  ['buy 15 eggs', 'buy 15 eggs', []],
  ['read chapter 3', 'read chapter 3', []],
  ['Call Tom now', 'Call Tom now', []],
  ['work on api', 'work on api', []],
  ['due diligence', 'due diligence', []],
  ['a.m. shift', 'a.m. shift', []],
  ['watch 24.12', 'watch 24.12', []],
  ['fix issue #123', 'fix issue #123', []],
  ['@cleo hello', '@cleo hello', []],
  ['why!!', 'why!!', []],
  ['email ana@example.com today', 'email ana@example.com', ['due 2026-12-22']],
  ['see $$groceries tomorrow', 'see $$groceries', ['due 2026-12-23']],
  ['open https://example.com/fri', 'open https://example.com/fri', []],
];

describe('capture', () => {
  it.each(PHRASES)('reads %j', (typed, left, parts) => {
    expect(read(typed)).toEqual({ text: left, parts });
  });

  it('reads a weekday on that day as today, unless its time has passed', () => {
    expect(read('fri', { now: FRI }).parts).toEqual(['due 2026-12-25']);
    expect(read('fri 5pm', { now: FRI }).parts).toEqual(['due 2026-12-25 17:00']);
    expect(read('fri 9am', { now: FRI }).parts).toEqual(['due 2027-01-01 09:00']);
    expect(read('end of week', { now: FRI }).parts).toEqual(['due 2026-12-25']);
  });

  it('reads 12/1 in the locale’s order', () => {
    expect(read('report 12/1', { locale: 'en-GB' }).parts).toEqual(['due 2027-01-12']);
    expect(read('report 12/1', { locale: 'en-US' }).parts).toEqual(['due 2027-12-01']);
  });

  it('starts next week on the locale’s first day', () => {
    expect(read('plan next week', { locale: 'en-US' }).parts).toEqual(['due 2026-12-27']);
    expect(read('plan next week', { locale: 'en-GB' }).parts).toEqual(['due 2026-12-28']);
  });

  it('means the day and time in the given zone', () => {
    // 20:00 UTC is already Wednesday 01:30 in Kolkata.
    const found = capture('call tomorrow 9am', { ...BASE, now: Date.UTC(2026, 11, 22, 20, 0), zone: 'Asia/Kolkata' });
    expect(found.parts[0]?.value).toEqual({ date: '2026-12-24', time: '09:00', at: '2026-12-24T03:30:00.000Z' });
  });

  it('names people by username or by a first name only one has', () => {
    expect(read('ask @ben', { people: [{ username: 'bsmith', name: 'Ben Smith' }] }).parts).toEqual(['person bsmith']);
    expect(read('ask @ben', { people: [{ username: 'b1', name: 'Ben Smith' }, { username: 'b2', name: 'Ben Jones' }] }).parts).toEqual([]);
    expect(read('ask @ben', { people: [] }).text).toBe('ask @ben');
  });

  it('says what it read the way the chips show it', () => {
    const found = capture('call vendor fri 5pm @ben !high #work from mon', BASE);
    expect(found.parts.map((part) => part.label)).toEqual(['Fri 25 Dec, 17:00', 'Ben Smith', 'High priority', '#work', 'From Mon 28 Dec']);
    expect(capture('gym every monday', BASE).parts[0]?.label).toBe('Every Monday, starting Mon 28 Dec');
    expect(capture('standup every monday 9am', BASE).parts[0]?.label).toBe('Every Monday');
    expect(capture('trip 9 dec 2027', BASE).parts[0]?.label).toContain('2027');
  });

  it('keeps the words of a part whose chip was closed, and reads the rest', () => {
    const text = 'call vendor fri 5pm @ben';
    const first = capture(text, BASE);
    const due = first.parts.find((part) => part.kind === 'due');
    if (!due) throw new Error('no due');
    expect(text.slice(due.start, due.end)).toBe('fri 5pm');
    const key = partKey(text, due);
    expect(key).toBe('due:fri 5pm');
    const again = capture(text, { ...BASE, keep: [key] });
    expect(again.parts.map(brief)).toEqual(['person ben']);
    expect(again.text).toBe('call vendor fri 5pm');
  });

  it('keeps every word that is not part of a chip', () => {
    for (const [typed] of PHRASES) {
      const found = capture(typed, BASE);
      const words = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      const shown = found.parts.flatMap((part) => words(typed.slice(part.start, part.end)));
      const all = words(typed);
      const left = words(found.text);
      // Every word typed is either in a chip or still in the text.
      for (const word of all) expect(shown.includes(word) || left.includes(word)).toBe(true);
    }
  });
});

describe('captureFields', () => {
  it('gives a time as an instant without a day, and a day as 09:00 with the day', () => {
    expect(captureFields(capture('call fri 5pm @ben !high #work', BASE).parts, 'UTC')).toEqual({
      dueAt: '2026-12-25T17:00:00.000Z',
      dueDate: null,
      assignees: ['ben'],
      priority: 'high',
      labels: ['work'],
    });
    expect(captureFields(capture('water tomorrow', BASE).parts, 'UTC')).toEqual({ dueAt: '2026-12-23T09:00:00.000Z', dueDate: '2026-12-23' });
    expect(captureFields(capture('standup from mon', BASE).parts, 'UTC')).toEqual({ startAt: '2026-12-28T00:00:00.000Z' });
  });

  it('gives a repeat without a due day its first day as the due day', () => {
    expect(captureFields(capture('gym every monday', BASE).parts, 'UTC')).toEqual({ repeat: 'FREQ=WEEKLY;BYDAY=MO', dueAt: '2026-12-28T09:00:00.000Z', dueDate: '2026-12-28' });
  });
});

describe('rest', () => {
  it('closes up the gaps the parts leave', () => {
    expect(rest('call (fri) now, please', [{ start: 6, end: 9 }])).toBe('call now, please');
    expect(rest('fri: call ben', [{ start: 0, end: 3 }])).toBe('call ben');
    expect(rest('call ben fri', [{ start: 9, end: 12 }])).toBe('call ben');
  });
});

describe('repeat rules', () => {
  it('reads and writes RRULE text', () => {
    const rule = readRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE');
    expect(rule).toMatchObject({ freq: 'WEEKLY', interval: 2, days: ['MO', 'WE'] });
    if (rule) expect(ruleText(rule)).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE');
    expect(readRule('FREQ=MONTHLY;BYDAY=-1FR')).toMatchObject({ freq: 'MONTHLY', nth: -1, days: ['FR'] });
  });

  it('says a rule in words', () => {
    expect(describeRule('FREQ=WEEKLY;BYDAY=MO', 'en-GB')).toBe('Every Monday');
    expect(describeRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE', 'en-GB')).toBe('Every 2 weeks on Monday and Wednesday');
    expect(describeRule('FREQ=MONTHLY;BYDAY=-1FR', 'en-GB')).toBe('Every last Friday');
    expect(describeRule('FREQ=MONTHLY;BYMONTHDAY=15', 'en-GB')).toBe('Every month on day 15');
    expect(describeRule('FREQ=DAILY;INTERVAL=3', 'en-GB')).toBe('Every 3 days');
    expect(describeRule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'en-GB')).toBe('Every weekday');
    expect(describeRule('BOGUS', 'en-GB')).toBe('Repeats');
  });

  it('finds the first day of a rule', () => {
    expect(firstDay('FREQ=MONTHLY;BYDAY=-1FR', { year: 2026, month: 12, day: 26 })).toEqual({ year: 2027, month: 1, day: 29 });
    expect(firstDay('FREQ=WEEKLY;BYDAY=MO', { year: 2026, month: 12, day: 22 })).toEqual({ year: 2026, month: 12, day: 28 });
  });

  it('offers the usual repeats for a due day', () => {
    const labels = repeatChoices({ year: 2026, month: 12, day: 25 }).map((choice) => choice.label);
    expect(labels).toEqual(['Every day', 'Every weekday', 'Every Friday', 'Every 2 weeks on Friday', 'Every month on day 25', 'Every last Friday', 'Every year']);
  });
});
