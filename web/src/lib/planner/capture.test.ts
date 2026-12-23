import { describe, expect, it } from 'vitest';
import type { CaptureOptions, CapturePart } from './capture';
import { capture, captureFields, partKey, rest } from './capture';
import { describeRule, firstDay, readRule, repeatChoices, ruleText, untilDay, untilEndOf } from './repeat';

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
    case 'remind':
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

// Tuesday 22 December 2026, 15:00 in Kolkata (where a probe found the readings fixed below).
const KOLKATA: CaptureOptions = { now: Date.UTC(2026, 11, 22, 9, 30), zone: 'Asia/Kolkata', locale: 'en-IN', people: PEOPLE };

// [typed, the text left, the parts read], in Kolkata.
const KOLKATA_PHRASES: readonly (readonly [string, string, readonly string[]])[] = [
  ['pay deposit day after tomorrow', 'pay deposit', ['due 2026-12-24']],
  ['pay deposit the day after tomorrow', 'pay deposit', ['due 2026-12-24']],
  ['ship release end of next week', 'ship release', ['due 2027-01-01']],
  ['kickoff first monday of january', 'kickoff', ['due 2027-01-04']],
  ['party last friday of march', 'party', ['due 2027-03-26']],
  ['review 2nd tuesday of next month', 'review', ['due 2027-01-12']],
  ['take pills every day until jan 31', 'take pills', ['repeat FREQ=DAILY;UNTIL=20270131T182959Z']],
  // A repeat's end, past its time or day too
  ['pills every day at 9am until jan 31', 'pills', ['repeat FREQ=DAILY;UNTIL=20270131T182959Z', 'due 2026-12-23 09:00']],
  ['review every monday 10am until march 1', 'review', ['repeat FREQ=WEEKLY;BYDAY=MO;UNTIL=20270301T182959Z', 'due 2026-12-28 10:00']],
  ['standup every weekday 9:30am until fri', 'standup', ['repeat FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20261225T182959Z', 'due 2026-12-23 09:30']],
  ['gym every mon wed fri 7am till end of month', 'gym', ['repeat FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20261231T182959Z', 'due 2026-12-23 07:00']],
  ['water every day ending jan 5', 'water', ['repeat FREQ=DAILY;UNTIL=20270105T182959Z']],
  ['read every day through fri', 'read', ['repeat FREQ=DAILY;UNTIL=20261225T182959Z']],
  ['stretch every day for 2 weeks', 'stretch', ['repeat FREQ=DAILY;UNTIL=20270104T182959Z']],
  ['gym every monday for 3 weeks', 'gym', ['repeat FREQ=WEEKLY;BYDAY=MO;UNTIL=20270117T182959Z']],
  ['rent every month for 3 months', 'rent', ['repeat FREQ=MONTHLY;UNTIL=20270321T182959Z']],
  ['submit until jan 31', 'submit', ['due 2027-01-31']],
  ['stretch every day for fun', 'stretch for fun', ['repeat FREQ=DAILY']],
  ['invoice next month on the 10th', 'invoice', ['due 2027-01-10']],
  ['invoice the 10th of next month', 'invoice', ['due 2027-01-10']],
  ['call mom tonight 8pm', 'call mom', ['due 2026-12-22 20:00']],
  ['call mom tonight at 8', 'call mom', ['due 2026-12-22 20:00']],
  ['call mom 8pm tonight', 'call mom', ['due 2026-12-22 20:00']],
  ['wish ana every 14 feb', 'wish ana', ['repeat FREQ=YEARLY']],
  ['wish ana every feb 14', 'wish ana', ['repeat FREQ=YEARLY']],
  ['wish ana every 14th feb', 'wish ana', ['repeat FREQ=YEARLY']],
  ['yoga weekly on tuesdays', 'yoga', ['repeat FREQ=WEEKLY;BYDAY=TU']],
  ['sync every 2 weeks on friday', 'sync', ['repeat FREQ=WEEKLY;INTERVAL=2;BYDAY=FR']],
  ['journal starting tomorrow every day', 'journal', ['start 2026-12-23', 'repeat FREQ=DAILY']],
  ['call dad on 25th', 'call dad', ['due 2026-12-25']],
  ['pay card every last day of the month', 'pay card', ['repeat FREQ=MONTHLY;BYMONTHDAY=-1']],
  ['rent every 15th of the month', 'rent', ['repeat FREQ=MONTHLY;BYMONTHDAY=15']],
  // Added phrases
  ['run this morning', 'run', ['due 2026-12-22 09:00']],
  ['nap this afternoon', 'nap', ['due 2026-12-22 15:00']],
  ['read this evening', 'read', ['due 2026-12-22 18:00']],
  ['read this evening at 7', 'read', ['due 2026-12-22 19:00']],
  ['dinner fri evening at 8', 'dinner', ['due 2026-12-25 20:00']],
  ['check in half an hour', 'check', ['due 2026-12-22 15:30']],
  ['check in an hour and a half', 'check', ['due 2026-12-22 16:30']],
  ['taxes quarterly', 'taxes', ['repeat FREQ=MONTHLY;INTERVAL=3']],
  ['p1 fix login', 'fix login', ['priority urgent']],
  ['fix login p4', 'fix login', ['priority low']],
  ['plan early next week', 'plan', ['due 2026-12-28']],
  ['plan mid next week', 'plan', ['due 2026-12-30']],
  ['plan this week', 'plan', ['due 2026-12-25']],
  ['plan next week', 'plan', ['due 2026-12-28']],
  ['plan end of next month', 'plan', ['due 2027-01-31']],
  // Reminders
  ['submit report fri remind me 30m before', 'submit report', ['due 2026-12-25', 'remind 2026-12-25 08:30']],
  ['submit report fri remind me 1 day before', 'submit report', ['due 2026-12-25', 'remind 2026-12-24 09:00']],
  ['submit fri 5pm remind 2 hours before', 'submit', ['due 2026-12-25 17:00', 'remind 2026-12-25 15:00']],
  ['report fri remind me tomorrow at 9', 'report', ['due 2026-12-25', 'remind 2026-12-23 09:00']],
  ['dentist fri 9am remind me at 8pm', 'dentist', ['due 2026-12-25 09:00', 'remind 2026-12-24 20:00']],
  ['lunch today 1pm remind me at noon', 'lunch', ['due 2026-12-22 13:00', 'remind 2026-12-22 12:00']],
  ['call ben remind me tomorrow at 9', 'call ben', ['remind 2026-12-23 09:00', 'due 2026-12-23 09:00']],
  ['remind me to call ben tomorrow at 9', 'call ben', ['remind 2026-12-23 09:00', 'due 2026-12-23 09:00']],
  ['standup every monday at 9am remind me 10m before', 'standup', ['repeat FREQ=WEEKLY;BYDAY=MO', 'due 2026-12-28 09:00', 'remind 2026-12-28 08:50']],
  // Without a due, a reminder before it stays words; so does "remind" not about the line.
  ['remind me 30m before', 'remind me 30m before', []],
  ['remind me to call ben', 'remind me to call ben', []],
  ['remind ana about lunch', 'remind ana about lunch', []],
  // Words that stay words
  ['buy 15 eggs', 'buy 15 eggs', []],
  ['Ask May about it', 'Ask May about it', []],
  ['sat down with ben', 'sat down with ben', []],
  ['read 1/2 the book', 'read 1/2 the book', []],
  ['see https://example.com/fri', 'see https://example.com/fri', []],
  ['meet on 2nd floor', 'meet on 2nd floor', []],
  ['meet on the 2nd floor', 'meet on the 2nd floor', []],
  ['app1 p5 p12', 'app1 p5 p12', []],
];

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

  it('reads the phrases a probe found wrong, and the added ones', () => {
    for (const [typed, left, parts] of KOLKATA_PHRASES) expect({ typed, ...read(typed, KOLKATA) }).toEqual({ typed, text: left, parts });
  });

  it('starts next week on Monday in every locale', () => {
    expect(read('plan next week', { locale: 'en-US' }).parts).toEqual(['due 2026-12-28']);
    expect(read('plan next week', { locale: 'en-IN' }).parts).toEqual(['due 2026-12-28']);
    expect(read('plan next week', { locale: 'en-GB' }).parts).toEqual(['due 2026-12-28']);
    // On a Sunday, next week starts tomorrow.
    expect(read('plan next week', { now: Date.UTC(2026, 11, 27, 10), locale: 'en-US' }).parts).toEqual(['due 2026-12-28']);
  });

  it('gives a repeat its first day: the day its words name, its start day, else today', () => {
    const first = (text: string) => capture(text, KOLKATA).parts.find((part) => part.kind === 'repeat')?.value;
    expect(first('wish ana every 14 feb')).toEqual({ rule: 'FREQ=YEARLY', first: '2027-02-14' });
    expect(first('journal starting tomorrow every day')).toEqual({ rule: 'FREQ=DAILY', first: '2026-12-23' });
    expect(first('journal every day starting tomorrow')).toEqual({ rule: 'FREQ=DAILY', first: '2026-12-23' });
    expect(first('take pills every day until jan 31')).toEqual({ rule: 'FREQ=DAILY;UNTIL=20270131T182959Z', first: '2026-12-22' });
    expect(capture('take pills every day until jan 31', KOLKATA).parts[0]?.label).toBe('Every day, until 31 Jan 2027, starting Tue, 22 Dec');
    expect(capture('wish ana every 14 feb', KOLKATA).parts[0]?.label).toBe('Every year, starting Sun, 14 Feb, 2027');
  });

  it('keeps a repeat and its end as words when its chip is closed', () => {
    const text = 'pills every day at 9am until jan 31';
    const repeat = capture(text, KOLKATA).parts.find((part) => part.kind === 'repeat');
    if (!repeat) throw new Error('no repeat');
    expect(repeat.label).toBe('Every day, until 31 Jan 2027');
    expect(text.slice(repeat.start, repeat.end)).toBe('every day at 9am until jan 31');
    expect(read(text, { ...KOLKATA, keep: [partKey(text, repeat)] })).toEqual({ text: 'pills every day until jan 31', parts: ['due 2026-12-23 09:00'] });
  });

  it('says reminders the way the chips show them', () => {
    const labels = (text: string) => capture(text, BASE).parts.map((part) => part.label);
    expect(labels('submit fri remind me 30m before')).toEqual(['Fri 25 Dec', 'Remind 30 minutes before']);
    expect(labels('submit fri remind 1 day before')).toEqual(['Fri 25 Dec', 'Remind 1 day before']);
    expect(labels('remind me to call ben tomorrow at 10')).toEqual(['Remind Wed 23 Dec, 10:00', 'Wed 23 Dec, 10:00']);
  });

  it('keeps a reminder’s words when its chip is closed', () => {
    const text = 'call ben remind me tomorrow at 9';
    const first = capture(text, BASE);
    const remind = first.parts.find((part) => part.kind === 'remind');
    if (!remind) throw new Error('no reminder');
    expect(text.slice(remind.start, remind.end)).toBe('remind me');
    const again = capture(text, { ...BASE, keep: [partKey(text, remind)] });
    expect({ text: again.text, parts: again.parts.map(brief) }).toEqual({ text: 'call ben remind me', parts: ['due 2026-12-23 09:00'] });
    const due = first.parts.find((part) => part.kind === 'due');
    if (!due) throw new Error('no due');
    // Without its due, "remind me" has nothing to remind of: all the words stay.
    expect(capture(text, { ...BASE, keep: [partKey(text, due)] })).toEqual({ text, parts: [] });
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
    for (const [typed, options] of [...PHRASES.map(([one]) => [one, BASE] as const), ...KOLKATA_PHRASES.map(([one]) => [one, KOLKATA] as const)]) {
      const found = capture(typed, options);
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
    // Due today, repeating daily until the end of 31 Jan in Kolkata.
    expect(captureFields(capture('take pills every day until jan 31', KOLKATA).parts, 'Asia/Kolkata')).toEqual({
      repeat: 'FREQ=DAILY;UNTIL=20270131T182959Z',
      dueAt: '2026-12-22T03:30:00.000Z',
      dueDate: '2026-12-22',
    });
  });

  it('gives the reminder as remindAt', () => {
    expect(captureFields(capture('submit fri 5pm remind me 30m before', BASE).parts, 'UTC')).toEqual({ dueAt: '2026-12-25T17:00:00.000Z', dueDate: null, remindAt: '2026-12-25T16:30:00.000Z' });
    expect(captureFields(capture('remind me to call ben tomorrow at 9', KOLKATA).parts, 'Asia/Kolkata')).toEqual({
      dueAt: '2026-12-23T03:30:00.000Z',
      dueDate: null,
      remindAt: '2026-12-23T03:30:00.000Z',
    });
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

  it('keeps and says a rule’s end day', () => {
    expect(untilEndOf({ year: 2027, month: 1, day: 31 }, 'Asia/Kolkata')).toBe('20270131T182959Z');
    expect(untilEndOf({ year: 2027, month: 1, day: 31 }, 'America/New_York')).toBe('20270201T045959Z');
    expect(untilDay('20270201T045959Z', 'America/New_York')).toEqual({ year: 2027, month: 1, day: 31 });
    expect(untilDay('20270131', 'Asia/Kolkata')).toEqual({ year: 2027, month: 1, day: 31 });
    const rule = readRule('FREQ=DAILY;UNTIL=20270131T182959Z');
    expect(rule).toMatchObject({ freq: 'DAILY', until: '20270131T182959Z' });
    if (rule) expect(ruleText(rule)).toBe('FREQ=DAILY;UNTIL=20270131T182959Z');
    expect(readRule('FREQ=DAILY;UNTIL=soon')).toBeNull();
    expect(describeRule('FREQ=DAILY;UNTIL=20270131T182959Z', 'en-GB', 'Asia/Kolkata')).toBe('Every day, until 31 Jan 2027');
    expect(describeRule('FREQ=WEEKLY;BYDAY=TU', 'en-GB', 'Asia/Kolkata')).toBe('Every Tuesday');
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
