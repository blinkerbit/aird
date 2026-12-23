// The Planner end to end on the staging kit (docs/planner-release.md, Verification):
// - ana types "call vendor fri 5pm @ben !high" into a line: the chips show the
//   reading, Enter sets the fields, Undo puts the words back;
// - the task reaches My tasks (ana and ben), ben's alerts, ben's Aird calendar
//   (the to-do row) and ben's Stalwart calendar (a free entry); moved to a Monday
//   in the calendar, everything follows; ticked, the entry goes;
// - Board drag, comments (live for a second person), Take it / Drop it, roles,
//   templates; polls (ranked with a quorum, find a time, Remind); the digest;
//   Lists and Polls with the flag off; an encrypted run.
// - The second run: the date reader in a line and in My tasks' add box (a day
//   after tomorrow, a repeat with its end, a reminder, p2, this evening), a
//   task sent to a chat (ticked there, watched by someone without the list,
//   followed live, removed), a ranked poll's count while open, a find-a-time
//   poll with no votes (pick a time, one event), and a narrow Planner (window
//   and workspace tile).
// The clock is the browser's (UTC here), so dates are worked out from today.
// Names are unique per run and project; what a test makes, it deletes.
import { randomUUID } from 'node:crypto';
import { expect as baseExpect, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page, test, type TestInfo } from '@playwright/test';
import { signIn } from '../staging/auth';
import type { Person } from '../staging/kit';
import { reseed } from '../staging/reseed';
import { baseURL, call, runName, tls, tryCall } from '../lists/support';

if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// Every page in UTC, so "5pm" is 17:00Z and a day is a UTC day.
test.use({ timezoneId: 'UTC', locale: 'en-US', actionTimeout: 30_000 });
// The kit shares the server with production: waits are long, tests have minutes.
const expect = baseExpect.configure({ timeout: 20_000 });
test.describe.configure({ timeout: 240_000 });

const DAY_MS = 86_400_000;

// ── Shapes the API answers with ────────────────────────────────────────────────

interface Assignee {
  readonly user: string;
  readonly doneAt: string | null;
}

interface Line {
  readonly id: string;
  readonly text: string;
  readonly done: boolean;
  readonly dueAt: string | null;
  readonly dueDate: string | null;
  readonly remindAt: string | null;
  readonly repeat?: string | null;
  readonly status: string;
  readonly priority: string;
  readonly assignees: readonly Assignee[];
  readonly commentCount: number;
}

interface SetReply {
  readonly created?: Record<string, { readonly id: string }>;
  readonly notCreated?: Record<string, unknown>;
  readonly notUpdated?: Record<string, { readonly type?: string; readonly description?: string }>;
}

interface Notice {
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly createdAt: number;
}

interface CalEntry {
  readonly uid: string;
  readonly title: string;
  readonly start: string;
  readonly duration?: string;
  readonly freeBusyStatus?: string;
  readonly showWithoutTime?: boolean;
  readonly participants?: Record<string, { readonly email?: string; readonly sendTo?: Record<string, string> }> | null;
}

// ── Dates (UTC, like the pages) ────────────────────────────────────────────────

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const startOfDay = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
/** Days from today to that instant's day. */
const daysAhead = (ms: number) => Math.round((startOfDay(ms) - startOfDay(Date.now())) / DAY_MS);
const weekdayLong = (ms: number) => new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(ms);
/** What My tasks calls a day: Today, Tomorrow, else "Friday, Dec 25". */
function groupName(ms: number): string {
  const ahead = daysAhead(ms);
  if (ahead === 0) return 'Today';
  if (ahead === 1) return 'Tomorrow';
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(ms);
}
/** What the month grid calls a day's date button: "Monday, December 28" ("Friday, Jan 1" on the 1st). */
function monthCellName(ms: number): string {
  const first = new Date(ms).getUTCDate() === 1;
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', day: 'numeric', month: first ? 'short' : 'long', timeZone: 'UTC' }).format(ms);
}
/** The Monday the calendar's "Due next Monday" means: the first one after today. */
function nextMonday(): number {
  const today = startOfDay(Date.now());
  const weekday = new Date(today).getUTCDay(); // 0 Sunday … 6 Saturday
  return today + ((8 - weekday) % 7 || 7) * DAY_MS;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Sign in on a fresh device of the same kind as this project, and wave away the encryption nudge. */
async function device(browser: Browser, info: TestInfo, who: Person, next: string, extra: BrowserContextOptions = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ ...info.project.use, ...extra, baseURL, ignoreHTTPSErrors: tls });
  const page = await context.newPage();
  await quietNudges(page);
  await signIn(page, who, next);
  return { context, page };
}

/**
 * Each address opens on its own, in one tile: the workspace a page load would
 * otherwise restore (shell/workspace.ts) puts every section visited so far side
 * by side. And "Turn on end-to-end encryption" asks on each new device, over the
 * add box on phones, and pressing its "Not now" takes the caret out of a line
 * being typed: this device has already said "Not now" (kit/e2ee/banner.tsx).
 */
async function quietNudges(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.removeItem('aird.next.shell.workspace');
    localStorage.setItem('aird.next.keys.banner.hiddenUntil', JSON.stringify(Date.now() + 14 * 86_400_000));
  });
}

const phone = (info: TestInfo) => info.project.name === 'phone';

/** A list made through the API the screen uses, shared with these people; returns its id. */
async function makeList(page: Page, title: string, participants: readonly string[] = []): Promise<string> {
  const made = await call<SetReply>(page, 'POST', '/api/next/lists/set', { type: 'List', account: 'me', create: { new: { title, visibility: 'private', participants } } });
  const id = made.created?.['new']?.id ?? '';
  expect(id, `making the list: ${JSON.stringify(made.notCreated)}`).not.toBe('');
  return id;
}

/** Lines made through the API, each a task; returns their ids in order. */
async function makeLines(page: Page, listId: string, lines: readonly Record<string, unknown>[]): Promise<string[]> {
  // The keys become the lines' ids.
  const keys = lines.map(() => randomUUID());
  const create: Record<string, Record<string, unknown>> = {};
  lines.forEach((line, at) => {
    create[keys[at] ?? ''] = { kind: 'checkbox', order: `a${at}`, ...line };
  });
  const made = await call<SetReply>(page, 'POST', '/api/next/lists/set', { type: 'ListItem', account: listId, create });
  expect(made.notCreated ?? {}, 'making the lines').toEqual({});
  return keys.map((key) => made.created?.[key]?.id ?? '');
}

const destroyList = (page: Page, id: string) => tryCall(page, 'POST', '/api/next/lists/set', { type: 'List', account: 'me', destroy: [id] });

async function lines(page: Page, listId: string): Promise<Line[]> {
  const got = await call<{ list: Line[] }>(page, 'POST', '/api/next/lists/get', { type: 'ListItem', account: listId });
  return got.list;
}

async function line(page: Page, listId: string, test: (line: Line) => boolean): Promise<Line | undefined> {
  return (await lines(page, listId)).find(test);
}

async function notices(page: Page): Promise<Notice[]> {
  return (await call<{ items: Notice[] }>(page, 'GET', '/api/next/notifications?limit=50')).items;
}

/** The person's own Stalwart calendar entries, read through Aird's mail gateway (JMAP). */
async function calendarEntries(page: Page, from: string, to: string): Promise<CalEntry[]> {
  const session = await page.request.get('/api/mail/jmap', { headers: { Accept: 'application/json' } });
  expect(session.ok(), `mail gateway: HTTP ${session.status()}`).toBe(true);
  const { apiUrl, primaryAccounts } = (await session.json()) as { apiUrl: string; primaryAccounts: Record<string, string> };
  const accountId = primaryAccounts['urn:ietf:params:jmap:calendars'];
  const reply = await page.request.post(apiUrl, {
    headers: { 'Content-Type': 'application/json', 'X-XSRFToken': await xsrf(page) },
    data: {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'],
      methodCalls: [
        ['CalendarEvent/query', { accountId, filter: { after: `${from}T00:00:00`, before: `${to}T00:00:00` } }, 'q'],
        ['CalendarEvent/get', { accountId, '#ids': { resultOf: 'q', name: 'CalendarEvent/query', path: '/ids' }, properties: ['uid', 'title', 'start', 'duration', 'freeBusyStatus', 'showWithoutTime', 'participants'] }, 'g'],
      ],
    },
  });
  expect(reply.ok(), `JMAP: HTTP ${reply.status()}`).toBe(true);
  const answers = ((await reply.json()) as { methodResponses: [string, { list?: CalEntry[] }, string][] }).methodResponses;
  return answers.find(([name]) => name === 'CalendarEvent/get')?.[1].list ?? [];
}

async function xsrf(page: Page): Promise<string> {
  const cookie = (await page.context().cookies()).find((c) => c.name === '_xsrf');
  return cookie?.value ?? '';
}

/** The person's Stalwart entry for a task (uid aird-list-<item>-<person>@…), or undefined. */
async function taskEntry(page: Page, itemId: string, around: number): Promise<CalEntry | undefined> {
  const entries = await calendarEntries(page, isoDay(around - 20 * DAY_MS), isoDay(around + 40 * DAY_MS));
  return entries.find((entry) => entry.uid.startsWith(`aird-list-${itemId}-`));
}

/** A row of My tasks: its text, in this list. */
function taskRow(page: Page, text: string, list: string, within?: Locator): Locator {
  return (within ?? page)
    .locator('li.planner-task')
    .filter({ hasText: `in ${list}` })
    .filter({ has: page.getByRole('button', { name: `Open “${text}”` }) });
}

/** A to-do on the calendar: its text, in this list (the chip's name says both). */
function todo(page: Page, text: string, list: string, within?: Locator): Locator {
  const name = page.getByRole('button', { name: new RegExp(`^(\\d{1,2}(:\\d\\d)? [AP]M, )?${escape(text)}, due .*, ${escape(list)}`) });
  return (within ?? page).locator('.cal-todo').filter({ has: name });
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Put the caret in a new line at the end of the list and type. */
async function typeNewLine(page: Page, text: string): Promise<void> {
  await page.getByRole('button', { name: /^Add (the first|a) line$/ }).first().click();
  await expect(page.locator('textarea:focus')).toHaveCount(1);
  await page.keyboard.type(text, { delay: 15 });
}

// ── 1–3: a task typed in a line, everywhere it shows ──────────────────────────────

test('words typed into a line become the task’s fields, and Undo puts them back', async ({ browser }, info) => {
  const title = `Vendors ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title, ['ben']);
  try {
    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    await expect(ana.page.getByRole('heading', { name: title })).toBeVisible();
    await typeNewLine(ana.page, 'call vendor fri 5pm @ben !high');

    // The chips say what the words mean before anything changes.
    const chips = ana.page.getByRole('group', { name: 'Read from the words' });
    await expect(chips).toBeVisible();
    await expect(chips).toContainText(/Fri, \w{3} \d{1,2}, 5:00 PM/);
    await expect(chips).toContainText('ben');
    await expect(chips).toContainText('High priority');
    await expect(chips.getByRole('button', { name: /^Keep “Fri, .*” as words$/ })).toBeVisible();

    await ana.page.keyboard.press('Enter');
    const set = ana.page.getByText(/^Set: Fri, .*, ben, High priority$/);
    await expect(set).toBeVisible();
    let task: Line | undefined;
    await expect
      .poll(async () => {
        task = await line(ana.page, listId, (one) => one.text === 'call vendor');
        return task?.priority ?? 'missing';
      })
      .toBe('high');
    const due = Date.parse(task?.dueAt ?? '');
    expect(weekdayLong(due), `due ${task?.dueAt}`).toBe('Friday');
    expect(new Date(due).toISOString().slice(11, 16)).toBe('17:00');
    expect(due).toBeGreaterThan(Date.now());
    expect(due - Date.now()).toBeLessThan(8 * DAY_MS);
    expect(task?.assignees.map((person) => person.user)).toEqual(['ben']);
    await expect(ana.page.getByRole('button', { name: 'Assigned to ben' })).toBeVisible();

    // Undo puts the words back and clears what they set.
    await ana.page.getByRole('button', { name: 'Undo' }).click();
    await expect
      .poll(async () => {
        const back = await line(ana.page, listId, (one) => one.id === task?.id);
        return back && { text: back.text, dueAt: back.dueAt, priority: back.priority, assignees: back.assignees.length };
      })
      .toEqual({ text: 'call vendor fri 5pm @ben !high', dueAt: null, priority: 'none', assignees: 0 });
    await expect(ana.page.getByRole('checkbox', { name: 'Mark done: call vendor fri 5pm @ben !high' })).toBeVisible();
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
  }
});

test('the task reaches My tasks, ben’s alert and both calendars, follows a move, and leaves when ticked', async ({ browser }, info) => {
  const title = `Supplies ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title, ['ben']);
  const ben = await device(browser, info, 'ben', '/files/');
  try {
    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    await typeNewLine(ana.page, 'call vendor fri 5pm @ben !high');
    await ana.page.keyboard.press('Enter');
    let task: Line | undefined;
    await expect
      .poll(async () => {
        task = await line(ana.page, listId, (one) => one.text === 'call vendor');
        return task?.assignees.length ?? 0;
      })
      .toBe(1);
    const itemId = task?.id ?? '';
    const due = Date.parse(task?.dueAt ?? '');

    // My tasks: under its day, for ana (All I can see) and for ben (Assigned to me).
    for (const [who, page, scope] of [['ana', ana.page, 'All I can see'], ['ben', ben.page, 'Assigned to me']] as const) {
      await page.goto('/planner?view=tasks');
      await page.getByRole('tab', { name: scope }).click();
      const day = page.getByRole('region', { name: groupName(due) });
      await expect(taskRow(page, 'call vendor', title, day), `${who}'s My tasks`).toBeVisible();
    }

    // ben's alert.
    await expect
      .poll(async () => (await notices(ben.page)).find((notice) => notice.kind === 'list.assigned' && notice.url.includes(itemId))?.title ?? '')
      .toBe('Ana Alvarez assigned you a task');

    // ben's Stalwart calendar: a free 15-minute entry at the due time.
    let entry: CalEntry | undefined;
    await expect
      .poll(async () => {
        entry = await taskEntry(ben.page, itemId, due);
        return entry?.title ?? '';
      })
      .toBe('☐ call vendor');
    expect(entry?.freeBusyStatus).toBe('free');
    expect(entry?.duration).toBe('PT15M');
    expect(entry?.start).toBe(`${isoDay(due)}T17:00:00`);

    // ben's Aird calendar: the to-do row (week view) and the month grid.
    await ben.page.goto(`/calendar?view=week&date=${isoDay(due)}`);
    const lane = ben.page.getByRole('group', { name: 'To-dos' });
    await expect(todo(ben.page, 'call vendor', title, lane).getByRole('checkbox', { name: 'Mark call vendor done' })).toBeVisible();

    // Moved to a Monday in the calendar: dragged in the month grid with a mouse, the menu on a phone.
    await ben.page.goto(`/calendar?view=month&date=${isoDay(due)}`);
    const chip = todo(ben.page, 'call vendor', title).locator('.cal-todo-main');
    await expect(chip).toBeVisible();
    let monday = due + 3 * DAY_MS;
    const cell = ben.page.locator('.cal-month-cell', { has: ben.page.getByRole('button', { name: monthCellName(monday), exact: true }) });
    if (!phone(info) && (await cell.count()) === 1) {
      const from = await chip.boundingBox();
      const to = await cell.boundingBox();
      if (!from || !to) throw new Error('no box to drag from or to');
      await ben.page.mouse.move(from.x + 12, from.y + from.height / 2);
      await ben.page.mouse.down();
      await ben.page.mouse.move(from.x + 24, from.y + from.height / 2 + 6, { steps: 3 });
      await ben.page.mouse.move(to.x + to.width / 2, to.y + to.height / 2 + 8, { steps: 12 });
      await expect(cell).toHaveAttribute('data-drop', '');
      await ben.page.mouse.up();
    } else {
      monday = nextMonday();
      await chip.click();
      await ben.page.getByRole('menuitem', { name: 'Due next Monday' }).click();
    }
    await expect(ben.page.getByText('Task moved.')).toBeVisible();
    const moved = `${isoDay(monday)}T17:00:00`;
    await expect.poll(async () => (await line(ana.page, listId, (one) => one.id === itemId))?.dueAt?.slice(0, 19)).toBe(moved);
    // The reminder that was at the due time moves with it.
    expect((await line(ana.page, listId, (one) => one.id === itemId))?.remindAt?.slice(0, 19)).toBe(moved);
    await expect.poll(async () => (await taskEntry(ben.page, itemId, monday))?.start ?? '').toBe(moved);
    // ana's My tasks and the list follow.
    await ana.page.goto('/planner?view=tasks');
    await ana.page.getByRole('tab', { name: 'All I can see' }).click();
    await expect(taskRow(ana.page, 'call vendor', title, ana.page.getByRole('region', { name: groupName(monday) }))).toBeVisible();
    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    const dueChip = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(monday);
    await expect(ana.page.locator('.lists-chip', { hasText: dueChip })).toBeVisible();

    // Ticked in ben's calendar: the entry goes.
    await todo(ben.page, 'call vendor', title).getByRole('checkbox', { name: 'Mark call vendor done' }).click();
    await expect(ben.page.getByText('Task done.')).toBeVisible();
    await expect(todo(ben.page, 'call vendor', title).getByRole('checkbox', { name: 'Mark call vendor not done' })).toHaveAttribute('aria-checked', 'true');
    await expect.poll(async () => (await taskEntry(ben.page, itemId, monday))?.uid ?? 'gone').toBe('gone');
    await expect(ana.page.getByRole('checkbox', { name: 'Mark not done: call vendor' })).toBeChecked();
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
    await ben.context.close();
  }
});

test('My tasks’ add box adds one task, its words read, to the list picked', async ({ browser }, info) => {
  const title = `Errands ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title);
  try {
    await ana.page.goto('/planner?view=tasks');
    const form = ana.page.locator('.planner-add');
    await form.getByRole('textbox', { name: 'New task' }).fill('post letters tomorrow !low');
    await form.getByRole('combobox', { name: 'List' }).selectOption({ label: title });
    // A real click: the chat bubble used to cover Add.
    await form.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(ana.page.getByText(`Added to ${title}.`)).toBeVisible();
    // Once: Add is a submit button with its own press, and it used to add the task twice.
    await expect.poll(async () => (await lines(ana.page, listId)).map((one) => `${one.text} · ${one.priority}`)).toEqual(['post letters · low']);
    const [made] = await lines(ana.page, listId);
    expect(made?.dueDate ?? made?.dueAt?.slice(0, 10)).toBe(isoDay(Date.now() + DAY_MS));
    // Nobody has it, so "Assigned to me" (the default) leaves it out: see the staging notes' open decisions.
    await ana.page.getByRole('tab', { name: 'All I can see' }).click();
    await expect(ana.page.locator('li.planner-task').filter({ hasText: 'post letters' }).filter({ hasText: `in ${title}` })).toBeVisible();
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
  }
});

// ── Lists: Board, comments, Take it, roles, templates ─────────────────────────────

/** Open a line's details from its menu. */
async function details(page: Page, itemId: string): Promise<Locator> {
  const row = page.locator(`li.lists-item[data-id="${itemId}"]`);
  await row.getByRole('button', { name: 'Line actions' }).first().click();
  await page.getByRole('menuitem', { name: 'Details' }).click();
  const dialog = page.getByRole('dialog', { name: 'Details' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('Board: a card dragged (or moved with the arrow keys) to another column changes its status', async ({ browser }, info) => {
  const title = `Launch ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title);
  try {
    const [draft] = await makeLines(ana.page, listId, [{ text: 'Draft the plan' }, { text: 'Book the room' }]);
    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    await ana.page.getByRole('tab', { name: 'Board' }).click();
    const board = ana.page.getByRole('region', { name: 'Board' });
    const card = board.getByRole('listitem', { name: 'Draft the plan, To do' });
    await expect(card).toBeVisible();
    await expect(board.getByRole('region', { name: 'To do, 2 tasks' })).toBeVisible();
    if (phone(info)) {
      // Touch has no HTML drag: the arrow keys on a focused card (or its details) move it.
      await card.focus();
      await ana.page.keyboard.press('ArrowRight');
    } else {
      await card.dragTo(board.getByRole('region', { name: /^Doing, / }));
    }
    await expect(board.getByRole('region', { name: 'Doing, 1 task' }).getByRole('listitem', { name: 'Draft the plan, Doing' })).toBeVisible();
    await expect.poll(async () => (await line(ana.page, listId, (one) => one.id === draft))?.status).toBe('doing');
    // The choice of view stays for this person.
    await ana.page.reload();
    await expect(ana.page.getByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true');
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
  }
});

test('comments: ana adds, edits and deletes one; ben sees each change live', async ({ browser }, info) => {
  const title = `Venue ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title, ['ben']);
  const ben = await device(browser, info, 'ben', '/files/');
  try {
    // ben has the task, so he hears about its comments (its people and its creator do).
    const [venue] = await makeLines(ana.page, listId, [{ text: 'Book the venue', assignees: ['ben'] }]);
    const itemId = venue ?? '';
    await ben.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    const benDetails = await details(ben.page, itemId);
    await expect(benDetails.getByText('No comments yet.')).toBeVisible();

    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    const anaDetails = await details(ana.page, itemId);
    await anaDetails.getByRole('textbox', { name: 'Add a comment' }).fill('Ask for the corner room');
    await anaDetails.getByRole('button', { name: 'Comment', exact: true }).click();
    await expect(anaDetails.getByText('Ask for the corner room', { exact: true })).toBeVisible();
    await expect(benDetails.getByText('Ask for the corner room', { exact: true })).toBeVisible();
    // ben has the task: a toast tells him at once.
    await expect(ben.page.getByText(/^Ana Alvarez commented on a task: Ask for the corn/)).toBeVisible();
    await expect.poll(async () => (await line(ana.page, listId, (one) => one.id === itemId))?.commentCount).toBe(1);

    await anaDetails.getByRole('button', { name: 'Edit', exact: true }).click();
    await anaDetails.getByRole('textbox', { name: 'Edit the comment' }).fill('Ask for the garden room');
    await anaDetails.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(anaDetails.getByText('Ask for the garden room', { exact: true })).toBeVisible();
    await expect(benDetails.getByText('Ask for the garden room', { exact: true })).toBeVisible();
    await expect(benDetails.getByText(/· edited/)).toBeVisible();
    // ben may not change ana's words.
    await expect(benDetails.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);

    await anaDetails.getByRole('button', { name: 'Delete', exact: true }).click();
    await ana.page.getByRole('dialog', { name: 'Delete this comment?' }).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(anaDetails.getByText('No comments yet.')).toBeVisible();
    await expect(benDetails.getByText('No comments yet.')).toBeVisible();
    // ben heard about the comment.
    await expect.poll(async () => (await notices(ben.page)).find((notice) => notice.kind === 'list.comment')?.title ?? '').toBe('Ana Alvarez commented on a task');
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
    await ben.context.close();
  }
});

test('Take it and Drop it: ben takes a task nobody has, then drops it', async ({ browser }, info) => {
  const title = `Chores ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title, ['ben']);
  const ben = await device(browser, info, 'ben', '/files/');
  try {
    const [bins] = await makeLines(ana.page, listId, [{ text: 'Take out the bins', dueAt: new Date(startOfDay(Date.now()) + DAY_MS + 9 * 3_600_000).toISOString() }]);
    const itemId = bins ?? '';
    await ben.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    await ben.page.getByRole('button', { name: 'Take “Take out the bins”' }).click();
    await expect(ben.page.getByRole('button', { name: 'Assigned to ben' })).toBeVisible();
    await expect.poll(async () => (await line(ana.page, listId, (one) => one.id === itemId))?.assignees.map((person) => person.user)).toEqual(['ben']);
    // ana made it, so she hears that ben took it.
    await expect.poll(async () => (await notices(ana.page)).some((notice) => notice.kind === 'list.taken' && notice.url.includes(itemId))).toBe(true);
    // ben's My tasks has it now.
    await ben.page.goto('/planner?view=tasks');
    await ben.page.getByRole('tab', { name: 'Assigned to me' }).click();
    await expect(taskRow(ben.page, 'Take out the bins', title)).toBeVisible();

    await ben.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    const dialog = await details(ben.page, itemId);
    await dialog.getByRole('button', { name: 'Drop it' }).click();
    await expect(dialog.getByRole('button', { name: 'Take it' })).toBeVisible();
    await expect.poll(async () => (await line(ana.page, listId, (one) => one.id === itemId))?.assignees.length).toBe(0);
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
    await ben.context.close();
  }
});

test('roles: cleo made a viewer can read the list but not change it', async ({ browser }, info) => {
  const title = `Budget ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title, ['ben', 'cleo']);
  const cleo = await device(browser, info, 'cleo', '/files/');
  try {
    const [quotes] = await makeLines(ana.page, listId, [{ text: 'Collect the quotes' }]);
    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    await ana.page.getByRole('button', { name: 'More for this list' }).click();
    await ana.page.getByRole('menuitem', { name: 'List settings' }).click();
    const settings = ana.page.getByRole('dialog', { name: 'List settings' });
    await settings.getByRole('combobox', { name: 'What cleo may do' }).selectOption({ label: 'Can view' });
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settings).toBeHidden();

    await cleo.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    await expect(cleo.page.getByRole('heading', { name: title })).toBeVisible();
    await expect(cleo.page.getByRole('checkbox', { name: 'Mark done: Collect the quotes' })).toBeDisabled();
    await expect(cleo.page.getByRole('button', { name: /^Add (the first|a) line$/ })).toHaveCount(0);
    await expect(cleo.page.getByRole('button', { name: 'Take “Collect the quotes”' })).toHaveCount(0);
    // The server says no too.
    const refused = await call<SetReply>(cleo.page, 'POST', '/api/next/lists/set', { type: 'ListItem', account: listId, update: { [quotes ?? '']: { done: true } } });
    expect(Object.keys(refused.notUpdated ?? {})).toEqual([quotes]);
    expect((await line(ana.page, listId, (one) => one.id === quotes))?.done).toBe(false);
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
    await cleo.context.close();
  }
});

test('New from template makes a list with the template’s lines', async ({ browser }, info) => {
  const title = `Porto trip ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/planner');
  let listId = '';
  try {
    await ana.page.getByRole('button', { name: 'New from template' }).click();
    const dialog = ana.page.getByRole('dialog', { name: 'New from template' });
    await dialog.getByRole('button', { name: /^Trip/ }).click();
    await expect(dialog.getByRole('button', { name: /^Trip/ })).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByRole('textbox', { name: 'Name of the new list' }).fill(title);
    await dialog.getByRole('button', { name: 'Use “Trip”' }).click();
    await expect(ana.page.getByText('List made from the template.')).toBeVisible();
    await expect(ana.page).toHaveURL(/[?&]list=/);
    listId = new URL(ana.page.url()).searchParams.get('list') ?? '';
    await expect(ana.page.getByRole('heading', { name: title })).toBeVisible();
    for (const text of ['Settle the dates', 'Book the travel', 'Pack']) await expect(ana.page.getByRole('checkbox', { name: `Mark done: ${text}` })).toBeVisible();
    expect((await lines(ana.page, listId)).length).toBeGreaterThanOrEqual(7);
  } finally {
    if (listId) await destroyList(ana.page, listId);
    await ana.context.close();
  }
});

// ── Polls: ranked with a quorum, find a time, Remind ──────────────────────────────

interface PollShape {
  readonly id: string;
  readonly decided?: boolean;
  readonly options: readonly { readonly id: string; readonly startsAt?: string | null }[];
  readonly result?: { readonly winner: string | null; readonly rounds: readonly unknown[] } | null;
}

async function poll(page: Page, id: string): Promise<PollShape | undefined> {
  return (await call<{ list: PollShape[] }>(page, 'POST', '/api/next/polls/get', { type: 'Poll', account: 'me', ids: [id] })).list[0];
}

const destroyPoll = (page: Page, id: string) => tryCall(page, 'POST', '/api/next/polls/set', { type: 'Poll', account: 'me', destroy: [id] });

/** JMAP calls through the mail gateway, as whoever `page` is signed in as. */
async function jmap(page: Page, calls: readonly [string, Record<string, unknown>, string][]): Promise<[string, Record<string, unknown>, string][]> {
  const session = await page.request.get('/api/mail/jmap', { headers: { Accept: 'application/json' } });
  const { apiUrl, primaryAccounts } = (await session.json()) as { apiUrl: string; primaryAccounts: Record<string, string> };
  const accountId = primaryAccounts['urn:ietf:params:jmap:calendars'];
  const reply = await page.request.post(apiUrl, {
    headers: { 'Content-Type': 'application/json', 'X-XSRFToken': await xsrf(page) },
    data: { using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'], methodCalls: calls.map(([name, args, tag]) => [name, { accountId, ...args }, tag]) },
  });
  expect(reply.ok(), `JMAP: HTTP ${reply.status()}`).toBe(true);
  return ((await reply.json()) as { methodResponses: [string, Record<string, unknown>, string][] }).methodResponses;
}

/** A busy hour in the person's own calendar; returns its id. */
async function busyHour(page: Page, start: string, title: string): Promise<string> {
  const [[, calendars]] = (await jmap(page, [['Calendar/get', {}, 'c']])) as [[string, { list: { id: string; isDefault?: boolean }[] }, string]];
  const calendar = calendars.list.find((one) => one.isDefault) ?? calendars.list[0];
  const [[, made]] = (await jmap(page, [
    ['CalendarEvent/set', { sendSchedulingMessages: false, create: { e: { '@type': 'Event', calendarIds: { [calendar?.id ?? '']: true }, title, start: start.slice(0, 19), timeZone: 'Etc/UTC', duration: 'PT1H', freeBusyStatus: 'busy' } } }, 's'],
  ])) as [[string, { created?: Record<string, { id: string }>; notCreated?: unknown }, string]];
  const id = made.created?.['e']?.id;
  if (!id) throw new Error(`no busy hour: ${JSON.stringify(made.notCreated)}`);
  return id;
}

async function dropEvents(page: Page, ids: readonly string[]): Promise<void> {
  try {
    if (ids.length) await jmap(page, [['CalendarEvent/set', { sendSchedulingMessages: false, destroy: ids }, 'd']]);
  } catch {
    // Clean-up only.
  }
}

test('ranked poll: the third vote reaches the quorum and decides it; the count, Decisions and a task follow', async ({ browser }, info) => {
  const run = runName(info);
  const question = `Offsite city? ${run}`;
  const prepTitle = `Offsite prep ${run}`;
  const ben = await device(browser, info, 'ben', '/planner?view=polls');
  const ana = await device(browser, info, 'ana', '/files/');
  const cleo = await device(browser, info, 'cleo', '/files/');
  const prep = await makeList(ben.page, prepTitle);
  let pollId = '';
  try {
    // ben asks, in the form: Rank them, closes at 3 votes, ana and cleo invited.
    await ben.page.getByRole('button', { name: 'New poll' }).first().click();
    const form = ben.page.getByRole('dialog', { name: 'New poll' });
    await form.getByLabel(/^Question/).fill(question);
    await form.getByRole('radio', { name: /^Rank them/ }).check();
    for (const [at, city] of ['Lisbon', 'Porto', 'Madrid'].entries()) {
      const box = form.getByRole('textbox', { name: `Option ${at + 1}` });
      if (!(await box.count())) await form.getByRole('button', { name: 'Add option' }).click();
      await box.fill(city);
    }
    await form.getByRole('switch', { name: /^Close when enough people have voted/ }).check();
    await form.getByRole('spinbutton', { name: 'Votes needed' }).fill('3');
    await form.getByRole('radio', { name: /^Only people you invite/ }).check();
    const people = form.getByRole('combobox', { name: /^People/ });
    for (const name of ['ana', 'cleo']) {
      await people.fill(name);
      await expect(ben.page.getByRole('option', { name: new RegExp(name, 'i') }).first()).toBeVisible();
      await people.press('Enter');
    }
    await form.getByRole('button', { name: 'Create poll' }).click();
    await expect(ben.page).toHaveURL(/[?&]poll=/);
    pollId = new URL(ben.page.url()).searchParams.get('poll') ?? '';
    const benView = ben.page.getByRole('article', { name: question });
    await expect(benView.getByText('Closes at 3 votes')).toBeVisible();

    // ana: Lisbon, Porto, Madrid (as offered). cleo: Porto first. ben: Madrid first.
    await ana.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const anaView = ana.page.getByRole('article', { name: question });
    await anaView.getByRole('button', { name: 'Vote', exact: true }).click();
    await expect(anaView.getByText('2 more votes close it')).toBeVisible();
    await cleo.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const cleoView = cleo.page.getByRole('article', { name: question });
    await cleoView.getByRole('button', { name: 'Move Porto up' }).click();
    await expect(cleoView.getByText('Porto is now in place 1.')).toBeAttached();
    await cleoView.getByRole('button', { name: 'Vote', exact: true }).click();
    await expect(benView.getByText('1 more vote closes it')).toBeVisible();
    await benView.getByRole('button', { name: 'Move Madrid up' }).click();
    await benView.getByRole('button', { name: 'Move Madrid up' }).click();
    await benView.getByRole('button', { name: 'Vote', exact: true }).click();

    // A three-way tie: Madrid (listed last) goes out, its vote moves to Lisbon.
    const result = benView.getByRole('region', { name: 'Result' });
    await expect(result.getByText('Decided: Lisbon')).toBeVisible();
    await result.getByText(/^How it was counted \(2 rounds\)$/).click();
    await expect(result.getByText('Madrid out')).toBeVisible();
    await expect(anaView.getByRole('region', { name: 'Result' }).getByText('Decided: Lisbon')).toBeVisible();
    const decided = await poll(ben.page, pollId);
    expect(decided?.decided).toBe(true);
    expect(decided?.result?.rounds.length).toBe(2);
    await expect.poll(async () => (await notices(ana.page)).some((notice) => notice.kind === 'poll.decided' && notice.url.includes(pollId))).toBe(true);

    // Decisions has it.
    await ana.page.goto('/planner?view=decisions');
    const decision = ana.page.getByRole('listitem').filter({ hasText: question });
    await expect(decision.getByText('Decided: Lisbon')).toBeVisible();

    // The result becomes a task in ben's list.
    await ben.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    await ben.page.getByRole('region', { name: 'Result' }).getByRole('button', { name: 'Make a task' }).click();
    const add = ben.page.getByRole('dialog', { name: 'Add a task' });
    await expect(add.getByRole('textbox', { name: 'New task' })).toHaveValue(`${question}: Lisbon`);
    await add.getByRole('combobox', { name: 'List' }).selectOption({ label: prepTitle });
    await add.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(ben.page.getByText(`Added to ${prepTitle}.`)).toBeVisible();
    await expect.poll(async () => (await lines(ben.page, prep)).map((one) => one.text)).toEqual([`${question}: Lisbon`]);
  } finally {
    if (pollId) await destroyPoll(ben.page, pollId);
    await destroyList(ben.page, prep);
    for (const one of [ana, ben, cleo]) await one.context.close();
  }
});

test('find-a-time poll: Remind, busy marks, votes, and the chosen time becomes an event for its voters', async ({ browser }, info) => {
  const run = runName(info);
  const question = `Design review slot? ${run}`;
  const eventTitle = `Design review ${run}`;
  const cleo = await device(browser, info, 'cleo', '/files/');
  const ana = await device(browser, info, 'ana', '/files/');
  const ben = await device(browser, info, 'ben', '/files/');
  // Two hours, two and three days from now (10:00 and 15:00 UTC).
  const day = startOfDay(Date.now()) + 2 * DAY_MS;
  const slots = [day + 10 * 3_600_000, day + DAY_MS + 15 * 3_600_000].map((start) => ({ label: '', startsAt: new Date(start).toISOString(), endsAt: new Date(start + 3_600_000).toISOString() }));
  let pollId = '';
  const benEvents: string[] = [];
  const cleoEvents: string[] = [];
  try {
    const made = await call<{ created?: Record<string, PollShape>; notCreated?: unknown }>(cleo.page, 'POST', '/api/next/polls/set', {
      type: 'Poll',
      account: 'me',
      create: { new: { question, options: slots, kind: 'time', visibility: 'private', people: ['ana', 'ben'], showVoters: true } },
    });
    pollId = made.created?.['new']?.id ?? '';
    expect(pollId, JSON.stringify(made.notCreated)).not.toBe('');
    const [first, second] = made.created?.['new']?.options ?? [];
    // ben is busy in the first hour.
    benEvents.push(await busyHour(ben.page, slots[0]?.startsAt ?? '', 'Dentist'));

    await cleo.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const view = cleo.page.getByRole('article', { name: question });
    await expect(view.getByText('Tick every time that suits you.')).toBeVisible();
    const options = view.locator('button.polls-option');
    await expect(options).toHaveCount(2);
    // Free/busy (calendar_freebusy is on in staging): ben busy in the first hour, free in the second.
    const extras = view.locator('.polls-option-extra');
    await expect(extras.nth(0)).toContainText(/Busy: [^.]*\bben\b/);
    await expect(extras.nth(1)).toContainText(/Free: [^.]*\bben\b/);

    // Remind the two who haven't voted; the button rests for the hour, after a reload too.
    await view.getByRole('button', { name: 'Remind' }).click();
    await expect(cleo.page.getByText('Reminded 2 people.')).toBeVisible();
    await expect(view.getByRole('button', { name: /^Reminded · again at / })).toBeDisabled();
    await cleo.page.reload();
    await expect(view.getByRole('button', { name: /^Reminded · again at / })).toBeDisabled();
    // The server keeps the hour too.
    const again = await cleo.page.request.post(`/api/next/polls/${encodeURIComponent(pollId)}/remind`, { headers: { Accept: 'application/json', 'X-XSRFToken': await xsrf(cleo.page) } });
    expect(again.status()).toBe(429);
    await expect.poll(async () => (await notices(ana.page)).find((notice) => notice.kind === 'poll.remind' && notice.url.includes(pollId))?.title ?? '').toBe('Cleo Chen asked for your vote');

    // ana suits both hours, ben the first.
    await ana.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const anaView = ana.page.getByRole('article', { name: question });
    await anaView.locator('button.polls-option').nth(0).click();
    await expect(anaView.locator('button.polls-option').nth(0)).toHaveAttribute('aria-pressed', 'true');
    await anaView.locator('button.polls-option').nth(1).click();
    await expect(anaView.locator('button.polls-option').nth(1)).toHaveAttribute('aria-pressed', 'true');
    await ben.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const benView = ben.page.getByRole('article', { name: question });
    await benView.locator('button.polls-option').nth(0).click();
    await expect(benView.locator('button.polls-option').nth(0)).toHaveAttribute('aria-pressed', 'true');
    await expect(view.getByText('Picked by ana, ben')).toBeVisible();

    // cleo closes it: the first hour wins and becomes an event inviting ana and ben.
    await cleo.page.getByRole('button', { name: 'More for this poll' }).click();
    await cleo.page.getByRole('menuitem', { name: 'Close voting now' }).click();
    const result = view.getByRole('region', { name: 'Result' });
    await expect(result.getByText(/^Decided: /)).toBeVisible();
    await result.getByRole('button', { name: 'Create event' }).click();
    const ask = cleo.page.getByRole('dialog', { name: 'Create an event at this time' });
    await ask.getByRole('textbox', { name: 'Event title' }).fill(eventTitle);
    await ask.getByRole('button', { name: 'Create event' }).click();
    await expect(cleo.page.getByText('Event created. The people who picked this time are invited.')).toBeVisible();
    let event: CalEntry | undefined;
    await expect
      .poll(async () => {
        event = (await calendarEntries(cleo.page, isoDay(day - DAY_MS), isoDay(day + 3 * DAY_MS))).find((entry) => entry.uid.startsWith(`aird-poll-${pollId}-${first?.id ?? ''}`));
        return event?.title ?? '';
      })
      .toBe(eventTitle);
    const invited = Object.values(event?.participants ?? {}).map((person) => (person.email ?? Object.values(person.sendTo ?? {})[0] ?? '').replace(/^mailto:/, '').split('@')[0]);
    expect(invited).toEqual(expect.arrayContaining(['ana', 'ben', 'cleo']));
    expect(event?.start).toBe(slots[0]?.startsAt.slice(0, 19));
    expect(second?.id).toBeTruthy();
  } finally {
    if (pollId) await destroyPoll(cleo.page, pollId);
    const mine = await calendarEntries(cleo.page, isoDay(day - DAY_MS), isoDay(day + 3 * DAY_MS)).catch(() => []);
    cleoEvents.push(...mine.filter((entry) => entry.uid.startsWith(`aird-poll-${pollId}-`)).map((entry) => (entry as unknown as { id: string }).id));
    await dropEvents(cleo.page, cleoEvents);
    await dropEvents(ben.page, benEvents);
    for (const one of [ana, ben, cleo]) await one.context.close();
  }
});

// ── Second run: the date reader, line cards, polls' live count and slot pick, a narrow Planner ──

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** The coming `weekday` (0 Sunday … 6 Saturday) at `hour` UTC: today included, unless that hour has passed. */
function coming(weekday: number, hour: number): number {
  const today = startOfDay(Date.now());
  let ahead = (weekday - new Date(today).getUTCDay() + 7) % 7;
  if (ahead === 0 && Date.now() >= today + hour * HOUR_MS) ahead = 7;
  return today + ahead * DAY_MS + hour * HOUR_MS;
}

/** One phrase for the date reader, what it leaves as text, and the fields it must set (in this page's zone, UTC). */
interface Reading {
  readonly typed: string;
  readonly text: string;
  /** A chip that must show while it is typed. */
  readonly chip: { readonly kind: string; readonly label: RegExp };
  readonly fields: (line: Line) => Record<string, unknown>;
  readonly want: Record<string, unknown>;
}

/** The phrases of the second staging run, with what they mean today (the kit's clock is this machine's). */
function readings(): { readonly all: readonly Reading[]; readonly pillsDue: number } {
  const now = Date.now();
  const today = startOfDay(now);
  const at = (ms: number) => new Date(ms).toISOString();
  const instant = (value: string | null) => (value ? new Date(Date.parse(value)).toISOString() : null);
  // "pills every day at 9am until <ten days on>": 9:00 today, or tomorrow once 9:00 has passed.
  const pillsDue = today + (now >= today + 9 * HOUR_MS ? DAY_MS : 0) + 9 * HOUR_MS;
  const end = today + 10 * DAY_MS;
  const endWords = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(end).toLowerCase();
  const friday = coming(5, 17);
  return {
    pillsDue,
    all: [
      {
        typed: 'pay deposit day after tomorrow',
        text: 'pay deposit',
        chip: { kind: 'due', label: /\w/ },
        fields: (one) => ({ dueDate: one.dueDate, dueAt: instant(one.dueAt) }),
        want: { dueDate: isoDay(today + 2 * DAY_MS), dueAt: at(today + 2 * DAY_MS + 9 * HOUR_MS) },
      },
      {
        typed: `pills every day at 9am until ${endWords}`,
        text: 'pills',
        chip: { kind: 'repeat', label: /^Every day, until / },
        fields: (one) => ({ repeat: one.repeat, dueAt: instant(one.dueAt), dueDate: one.dueDate }),
        want: { repeat: `FREQ=DAILY;UNTIL=${isoDay(end).replace(/-/g, '')}T235959Z`, dueAt: at(pillsDue), dueDate: null },
      },
      {
        typed: 'submit form fri 5pm remind me 30m before',
        text: 'submit form',
        chip: { kind: 'remind', label: /^Remind 30 minutes before$/ },
        fields: (one) => ({ dueAt: instant(one.dueAt), remindAt: instant(one.remindAt) }),
        want: { dueAt: at(friday), remindAt: at(friday - 30 * MINUTE_MS) },
      },
      {
        typed: 'p2 fix login',
        text: 'fix login',
        chip: { kind: 'priority', label: /^High priority$/ },
        fields: (one) => ({ priority: one.priority }),
        want: { priority: 'high' },
      },
      {
        typed: 'call ben this evening',
        text: 'call ben',
        chip: { kind: 'due', label: /6:00\s?PM/ },
        fields: (one) => ({ dueAt: instant(one.dueAt), dueDate: one.dueDate }),
        want: { dueAt: at(today + 18 * HOUR_MS), dueDate: null },
      },
    ],
  };
}

test('the date reader in a list line: day after tomorrow, a repeat with an end, a reminder, p2, this evening', async ({ browser }, info) => {
  const title = `Reader ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title);
  try {
    const { all, pillsDue } = readings();
    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    await expect(ana.page.getByRole('heading', { name: title })).toBeVisible();
    for (const reading of all) {
      await typeNewLine(ana.page, reading.typed);
      const chips = ana.page.getByRole('group', { name: 'Read from the words' });
      await expect(chips.locator(`[data-kind="${reading.chip.kind}"]`).filter({ hasText: reading.chip.label })).toBeVisible();
      await ana.page.keyboard.press('Enter');
      await expect(ana.page.getByText(/^Set: /).first()).toBeVisible();
      let found: Line | undefined;
      await expect
        .poll(async () => {
          found = await line(ana.page, listId, (one) => one.text === reading.text);
          return found ? reading.fields(found) : `no line “${reading.text}”`;
        }, { message: reading.typed })
        .toEqual(reading.want);
      await expect(ana.page.getByRole('checkbox', { name: `Mark done: ${reading.text}` })).toBeVisible();
      if (reading.chip.kind === 'remind') {
        // The line shows its reminder (a bell chip at 4:30 PM) beside its due time.
        const row = ana.page.locator(`li.lists-item[data-id="${found?.id ?? ''}"]`);
        await expect(row.locator('.lists-chip').filter({ hasText: /4:30\s?PM/ })).toBeVisible();
      }
    }
    // Ticked, the repeating task rolls to its next day and is open again.
    const pills = await line(ana.page, listId, (one) => one.text === 'pills');
    await ana.page.getByRole('checkbox', { name: 'Mark done: pills' }).click();
    await expect
      .poll(async () => {
        const now = await line(ana.page, listId, (one) => one.id === pills?.id);
        return now && { done: now.done, dueAt: new Date(Date.parse(now.dueAt ?? '')).toISOString() };
      })
      .toEqual({ done: false, dueAt: new Date(pillsDue + DAY_MS).toISOString() });
    await expect(ana.page.getByRole('checkbox', { name: 'Mark done: pills' })).not.toBeChecked();
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
  }
});

test('the date reader in My tasks’ add box: the same phrases, the chips first, then one task each', async ({ browser }, info) => {
  const title = `Reader box ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title);
  try {
    const { all, pillsDue } = readings();
    await ana.page.goto('/planner?view=tasks');
    const form = ana.page.locator('.planner-add');
    const box = form.getByRole('textbox', { name: 'New task' });
    for (const reading of all) {
      await box.fill(reading.typed);
      await form.getByRole('combobox', { name: 'List' }).selectOption({ label: title });
      const chips = form.getByRole('group', { name: 'Read from the words' });
      await expect(chips.locator(`[data-kind="${reading.chip.kind}"]`).filter({ hasText: reading.chip.label })).toBeVisible();
      await form.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(box).toHaveValue('');
      await expect(ana.page.getByText(`Added to ${title}.`).first()).toBeVisible();
      await expect
        .poll(async () => {
          const found = (await lines(ana.page, listId)).filter((one) => one.text === reading.text);
          return found.length === 1 && found[0] ? reading.fields(found[0]) : `${found.length} lines “${reading.text}”`;
        }, { message: reading.typed })
        .toEqual(reading.want);
    }
    // Ticked in My tasks, the repeating task moves to its next day there.
    await ana.page.getByRole('tab', { name: 'Assigned to me' }).click();
    await expect(taskRow(ana.page, 'pills', title, ana.page.getByRole('region', { name: groupName(pillsDue) }))).toBeVisible();
    await taskRow(ana.page, 'pills', title).getByRole('checkbox', { name: 'Mark “pills” done' }).click();
    await expect.poll(async () => Date.parse((await line(ana.page, listId, (one) => one.text === 'pills'))?.dueAt ?? '')).toBe(pillsDue + DAY_MS);
    await expect(taskRow(ana.page, 'pills', title, ana.page.getByRole('region', { name: groupName(pillsDue + DAY_MS) }))).toBeVisible();
    await expect(taskRow(ana.page, 'pills', title).getByRole('checkbox', { name: 'Mark “pills” done' })).not.toBeChecked();
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
  }
});

/** The seeded group chat of ana, ben and cleo. */
async function groupChat(page: Page, title: string): Promise<string> {
  const data = await call<{ conversations: { id: string; kind: string; title?: string }[] }>(page, 'GET', '/api/chat/conversations');
  const found = data.conversations.find((one) => one.kind !== 'dm' && one.title === title);
  if (!found) throw new Error(`no group chat “${title}”`);
  return found.id;
}

/** A line card in the open chat, by the task's words. */
function lineCard(page: Page, text: string): Locator {
  return page.getByRole('log', { name: 'Messages' }).locator('.chat-card').filter({ hasText: text });
}

test('a task sent to a chat: ben ticks it there, cleo only watches, ana’s changes follow, and a deleted task says so', async ({ browser }, info) => {
  const run = runName(info);
  const title = `Hall ${run}`;
  const task = `Order the chairs ${run}`;
  const ana = await device(browser, info, 'ana', '/files/');
  // Shared with ben (he may edit); cleo is in the chat but not on the list.
  const listId = await makeList(ana.page, title, ['ben']);
  const ben = await device(browser, info, 'ben', '/files/');
  const cleo = await device(browser, info, 'cleo', '/files/');
  try {
    const [made] = await makeLines(ana.page, listId, [{ text: task }]);
    const itemId = made ?? '';
    const group = await groupChat(ana.page, 'Q3 planning');

    // ana: the line's menu, Send to chat, the group.
    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    const row = ana.page.locator(`li.lists-item[data-id="${itemId}"]`);
    await row.getByRole('button', { name: 'Line actions' }).first().click();
    await ana.page.getByRole('menuitem', { name: 'Send to chat' }).click();
    const pick = ana.page.getByRole('dialog', { name: 'Send the task to a chat' });
    await expect(pick.getByText(/It doesn't give them the list/)).toBeVisible();
    await pick.getByRole('combobox', { name: 'Chat' }).selectOption({ label: 'Q3 planning' });
    await pick.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(ana.page.getByText('Sent to the chat.')).toBeVisible();
    await expect(pick).toBeHidden();

    // ben may edit the line: the card has a tick.
    await ben.page.goto(`/chat?c=${encodeURIComponent(group)}`);
    const benCard = lineCard(ben.page, task);
    await expect(benCard.getByRole('checkbox', { name: `Mark ${task} done` })).toHaveAttribute('aria-checked', 'false');
    // cleo can't see the list: the card is view only, with no tick.
    await cleo.page.goto(`/chat?c=${encodeURIComponent(group)}`);
    const cleoCard = lineCard(cleo.page, task);
    await expect(cleoCard.getByText('View only')).toBeVisible();
    await expect(cleoCard.getByRole('img', { name: 'Not done' })).toBeVisible();
    await expect(cleoCard.getByRole('checkbox')).toHaveCount(0);

    // ben ticks it in the chat: the list shows it done, and cleo's card follows live.
    await benCard.getByRole('checkbox', { name: `Mark ${task} done` }).click();
    await expect(ben.page.getByText('Task done.')).toBeVisible();
    await expect(benCard.getByRole('checkbox', { name: `Mark ${task} not done` })).toHaveAttribute('aria-checked', 'true');
    await expect.poll(async () => (await line(ana.page, listId, (one) => one.id === itemId))?.done).toBe(true);
    await expect(ana.page.getByRole('checkbox', { name: `Mark not done: ${task}` })).toBeChecked();
    await expect(cleoCard.getByRole('img', { name: 'Done' })).toBeVisible();

    // cleo can't open the list: the server gives her nothing and her card has no Open.
    const hers = await cleo.page.request.post('/api/next/lists/get', { headers: { Accept: 'application/json', 'X-XSRFToken': await xsrf(cleo.page) }, data: { type: 'ListItem', account: listId } });
    const body = hers.ok() ? ((await hers.json()) as { list?: Line[] }) : { list: [] };
    expect(body.list ?? []).toEqual([]);
    const refused = await cleo.page.request.post(`/api/next/planner/tasks/${encodeURIComponent(itemId)}`, { headers: { Accept: 'application/json', 'X-XSRFToken': await xsrf(cleo.page) }, data: { done: false } });
    expect(refused.ok(), `cleo's tick: HTTP ${refused.status()}`).toBe(false);
    await expect(cleoCard.getByRole('button', { name: 'Open task' })).toHaveCount(0);
    await expect(benCard.getByRole('button', { name: 'Open task' })).toBeVisible();
    if (!phone(info)) {
      // The task's address, opened anyway: it can't be found. (On a phone's fresh page load the
      // toast came and went before the check began: see the staging notes.)
      await cleo.page.goto(`/lists?note=${encodeURIComponent(itemId)}`);
      await expect(cleo.page.getByText("That task couldn't be found.")).toBeVisible();
      await expect(cleo.page.getByRole('heading', { name: title })).toHaveCount(0);
      await cleo.page.goto(`/chat?c=${encodeURIComponent(group)}`);
    }
    await expect(cleoCard.getByRole('img', { name: 'Done' })).toBeVisible();

    // ana un-ticks it in the list: both cards follow.
    await ana.page.getByRole('checkbox', { name: `Mark not done: ${task}` }).click();
    await expect.poll(async () => (await line(ana.page, listId, (one) => one.id === itemId))?.done).toBe(false);
    await expect(benCard.getByRole('checkbox', { name: `Mark ${task} done` })).toHaveAttribute('aria-checked', 'false');
    await expect(cleoCard.getByRole('img', { name: 'Not done' })).toBeVisible();

    // ana deletes the line: both cards say the task was removed.
    await row.getByRole('button', { name: 'Line actions' }).first().click();
    await ana.page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await expect.poll(async () => (await line(ana.page, listId, (one) => one.id === itemId))?.id ?? 'gone').toBe('gone');
    await expect(benCard.getByText('This task was removed.')).toBeVisible();
    await expect(cleoCard.getByText('This task was removed.')).toBeVisible();
    await expect(cleoCard.getByRole('button', { name: 'Open task' })).toHaveCount(0);
  } finally {
    await destroyList(ana.page, listId);
    for (const one of [ana, ben, cleo]) await one.context.close();
  }
});

test('ranked poll while open: nothing before the first vote, then “If it closed now” with its rounds', async ({ browser }, info) => {
  const question = `Team dinner? ${runName(info)}`;
  const ben = await device(browser, info, 'ben', '/files/');
  const ana = await device(browser, info, 'ana', '/files/');
  const cleo = await device(browser, info, 'cleo', '/files/');
  let pollId = '';
  try {
    const made = await call<{ created?: Record<string, PollShape>; notCreated?: unknown }>(ben.page, 'POST', '/api/next/polls/set', {
      type: 'Poll',
      account: 'me',
      create: { new: { question, options: ['Tapas', 'Ramen', 'Pizza'], kind: 'ranked', visibility: 'private', people: ['ana', 'cleo'] } },
    });
    pollId = made.created?.['new']?.id ?? '';
    expect(pollId, JSON.stringify(made.notCreated)).not.toBe('');
    await ben.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const benView = ben.page.getByRole('article', { name: question });
    await expect(benView.getByRole('button', { name: 'Vote', exact: true })).toBeVisible();
    // No votes: no count so far.
    await expect(benView.getByRole('region', { name: 'Count so far' })).toHaveCount(0);
    await expect(benView.getByText(/If it closed now/)).toHaveCount(0);

    // ana: Tapas, Ramen, Pizza (as offered). cleo: Ramen first.
    await ana.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const anaView = ana.page.getByRole('article', { name: question });
    await anaView.getByRole('button', { name: 'Vote', exact: true }).click();
    await expect(anaView.getByRole('region', { name: 'Count so far' })).toContainText(/If it closed now: Tapas · 1 round(?!s)/);
    await cleo.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const cleoView = cleo.page.getByRole('article', { name: question });
    await cleoView.getByRole('button', { name: 'Move Ramen up' }).click();
    await expect(cleoView.getByText('Ramen is now in place 1.')).toBeAttached();
    await cleoView.getByRole('button', { name: 'Vote', exact: true }).click();

    // Two votes: the server's count so far, and ben's page (open all along) says it.
    let live: { winner: string | null; rounds: readonly unknown[] } | null = null;
    await expect
      .poll(async () => {
        live = (await call<{ list: { liveResult?: { winner: string | null; rounds: readonly unknown[] } | null }[] }>(ben.page, 'POST', '/api/next/polls/get', { type: 'Poll', account: 'me', ids: [pollId] })).list[0]?.liveResult ?? null;
        return live?.rounds.length ?? 0;
      })
      .toBeGreaterThan(1);
    const shown = live as { winner: string | null; rounds: readonly unknown[] } | null;
    const options = (await poll(ben.page, pollId))?.options ?? [];
    const leader = ['Tapas', 'Ramen', 'Pizza'][options.findIndex((one) => one.id === shown?.winner)] ?? '?';
    const count = benView.getByRole('region', { name: 'Count so far' });
    await expect(count).toContainText(`If it closed now: ${leader} · ${shown?.rounds.length ?? 0} rounds`);
    await count.getByText(/^If it closed now/).click();
    await expect(count.locator('.polls-round-list > li')).toHaveCount(shown?.rounds.length ?? 0);
    await expect(count.getByText(/It changes as people vote\./)).toBeVisible();
    // Still open: no result yet.
    await expect(benView.getByRole('region', { name: 'Result' })).toHaveCount(0);
  } finally {
    if (pollId) await destroyPoll(ben.page, pollId);
    for (const one of [ana, ben, cleo]) await one.context.close();
  }
});

test('find-a-time poll closed with no votes: the organizer picks a time, Create event makes it, and asking again says it has one', async ({ browser }, info) => {
  const run = runName(info);
  const question = `Retro slot? ${run}`;
  const eventTitle = `Retro ${run}`;
  const cleo = await device(browser, info, 'cleo', '/files/');
  // Three and four days from now, 11:00 and 14:00 UTC.
  const day = startOfDay(Date.now()) + 3 * DAY_MS;
  const slots = [day + 11 * HOUR_MS, day + DAY_MS + 14 * HOUR_MS].map((start) => ({ label: '', startsAt: new Date(start).toISOString(), endsAt: new Date(start + HOUR_MS).toISOString() }));
  let pollId = '';
  try {
    const made = await call<{ created?: Record<string, PollShape>; notCreated?: unknown }>(cleo.page, 'POST', '/api/next/polls/set', {
      type: 'Poll',
      account: 'me',
      create: { new: { question, options: slots, kind: 'time', visibility: 'private', people: ['ana', 'ben'] } },
    });
    pollId = made.created?.['new']?.id ?? '';
    expect(pollId, JSON.stringify(made.notCreated)).not.toBe('');
    const [first, second] = made.created?.['new']?.options ?? [];

    await cleo.page.goto(`/planner?poll=${encodeURIComponent(pollId)}`);
    const view = cleo.page.getByRole('article', { name: question });
    await expect(view.locator('button.polls-option')).toHaveCount(2);
    await cleo.page.getByRole('button', { name: 'More for this poll' }).click();
    await cleo.page.getByRole('menuitem', { name: 'Close voting now' }).click();
    const result = view.getByRole('region', { name: 'Result' });
    const choose = result.getByRole('group', { name: 'Nobody voted. Pick the time for the event' });
    await expect(choose).toBeVisible();
    await expect(choose.getByRole('radio')).toHaveCount(2);
    // Create event with no time picked says so.
    await result.getByRole('button', { name: 'Create event' }).click();
    await expect(result.getByRole('alert')).toHaveText('Pick a time first.');

    // The second time: everyone the poll was for is invited.
    await choose.getByRole('radio').nth(1).check();
    await expect(result.getByRole('alert')).toHaveCount(0);
    await result.getByRole('button', { name: 'Create event' }).click();
    const ask = cleo.page.getByRole('dialog', { name: 'Create an event at this time' });
    await expect(ask.getByText(/Nobody picked this time, so everyone the poll was for gets an invitation/)).toBeVisible();
    await ask.getByRole('textbox', { name: 'Event title' }).fill(eventTitle);
    await ask.getByRole('button', { name: 'Create event' }).click();
    await expect(cleo.page.getByText('Event created. Everyone the poll was for is invited.')).toBeVisible();
    let event: CalEntry | undefined;
    await expect
      .poll(async () => {
        event = (await calendarEntries(cleo.page, isoDay(day - DAY_MS), isoDay(day + 3 * DAY_MS))).find((entry) => entry.uid.startsWith(`aird-poll-${pollId}-`));
        return event?.title ?? '';
      })
      .toBe(eventTitle);
    expect(event?.uid.startsWith(`aird-poll-${pollId}-${second?.id ?? '?'}`), event?.uid).toBe(true);
    expect(event?.start).toBe(slots[1]?.startsAt.slice(0, 19));
    const invited = Object.values(event?.participants ?? {}).map((person) => (person.email ?? Object.values(person.sendTo ?? {})[0] ?? '').replace(/^mailto:/, '').split('@')[0]);
    expect(invited).toEqual(expect.arrayContaining(['ana', 'ben', 'cleo']));

    // Asked again, at the other time: the poll already has its event, and no second one is made.
    await choose.getByRole('radio').nth(0).check();
    await result.getByRole('button', { name: 'Create event' }).click();
    await ask.getByRole('textbox', { name: 'Event title' }).fill(`${eventTitle} again`);
    await ask.getByRole('button', { name: 'Create event' }).click();
    await expect(cleo.page.getByText(/^This poll already has an event: /)).toBeVisible();
    const events = (await calendarEntries(cleo.page, isoDay(day - DAY_MS), isoDay(day + 3 * DAY_MS))).filter((entry) => entry.uid.startsWith(`aird-poll-${pollId}-`));
    expect(events.map((entry) => entry.title)).toEqual([eventTitle]);
    expect(first?.id).toBeTruthy();
  } finally {
    const mine = await calendarEntries(cleo.page, isoDay(day - DAY_MS), isoDay(day + 3 * DAY_MS)).catch(() => []);
    if (pollId) await destroyPoll(cleo.page, pollId);
    await dropEvents(cleo.page, mine.filter((entry) => entry.uid.startsWith(`aird-poll-${pollId}-`)).map((entry) => (entry as unknown as { id: string }).id));
    await cleo.context.close();
  }
});

test('a narrow Planner folds its rail behind a button, and the open list keeps its width', async ({ browser }, info) => {
  test.skip(phone(info), 'a phone shows one pane at a time already');
  const title = `Kitchen renovation ${runName(info)}`;
  const ana = await device(browser, info, 'ana', '/files/');
  const listId = await makeList(ana.page, title);
  try {
    await makeLines(ana.page, listId, [{ text: 'Measure the walls' }]);
    // Wider than a phone (640), narrower than a rail beside a list needs.
    await ana.page.setViewportSize({ width: 820, height: 800 });
    await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
    const heading = ana.page.getByRole('heading', { name: title });
    await expect(heading).toBeVisible();
    const toggle = ana.page.getByRole('button', { name: 'Tasks, lists and polls' });
    const rail = ana.page.locator('.planner-rail');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(rail).toBeHidden();
    // The title reads across the pane: one or two lines, not a letter per line.
    const before = await heading.boundingBox();
    const lineHeight = await heading.evaluate((el) => Number.parseFloat(getComputedStyle(el).lineHeight) || Number.parseFloat(getComputedStyle(el).fontSize) * 1.5);
    expect(before?.width ?? 0).toBeGreaterThan(300);
    expect(before?.height ?? Infinity).toBeLessThan(lineHeight * 2.5);

    // The button slides the rail over the pane (the pane doesn't move), with the focus in it.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(rail).toBeVisible();
    await expect(rail.getByRole('link', { name: /My tasks/ }).first()).toBeVisible();
    await expect(rail.locator(':focus')).toHaveCount(1);
    expect((await heading.boundingBox())?.x).toBeCloseTo(before?.x ?? 0, 0);
    // Escape folds it again and gives the focus back.
    await ana.page.keyboard.press('Escape');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(rail).toBeHidden();
    await expect(toggle).toBeFocused();
    // Opened, then something picked in it: it folds away.
    await toggle.click();
    await rail.getByRole('link', { name: /My tasks/ }).first().click();
    await expect(rail).toBeHidden();

    // With room, the rail is beside the pane and the button is gone.
    await ana.page.setViewportSize({ width: 1280, height: 800 });
    await expect(rail).toBeVisible();
    await expect(toggle).toBeHidden();

    // A wide window with Files and the Planner side by side: the Planner's tile, not the window, decides.
    const path = `/planner?list=${encodeURIComponent(listId)}`;
    const tiled = async (share: number) => {
      const page = await ana.context.newPage();
      await quietNudges(page);
      await page.addInitScript(
        ([planner, ratio]) => {
          const tree = { kind: 'split', id: 'w1', axis: 'row', ratio, a: { kind: 'leaf', id: 'w2', section: 'files', path: '/files/' }, b: { kind: 'leaf', id: 'w3', section: 'planner', path: planner } };
          localStorage.setItem('aird.next.shell.workspace', JSON.stringify({ v: 1, tree, focused: 'w3' }));
        },
        [path, 1 - share] as const,
      );
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(path);
      const screen = page.locator('.planner-screen');
      await expect(screen.getByRole('heading', { name: title })).toBeVisible();
      return { page, screen, width: (await screen.boundingBox())?.width ?? 0 };
    };
    // About two thirds of the window: the rail folds behind the button there too.
    const wide = await tiled(0.65);
    expect(wide.width, 'a tile between a phone and a rail beside a list').toBeGreaterThan(640);
    expect(wide.width).toBeLessThan(896);
    const inTile = wide.screen.getByRole('button', { name: 'Tasks, lists and polls' });
    await expect(inTile).toBeVisible();
    await expect(wide.screen.locator('.planner-rail')).toBeHidden();
    expect((await wide.screen.getByRole('heading', { name: title }).boundingBox())?.width ?? 0).toBeGreaterThan(300);
    await inTile.click();
    await expect(wide.screen.locator('.planner-rail')).toBeVisible();
    await wide.page.keyboard.press('Escape');
    await expect(wide.screen.locator('.planner-rail')).toBeHidden();
    await expect(inTile).toBeFocused();
    // Half the window (under 640): one pane at a time, as on a phone, with the title across it and Back to lists.
    const half = await tiled(0.5);
    expect(half.width).toBeLessThan(640);
    expect((await half.screen.getByRole('heading', { name: title }).boundingBox())?.width ?? 0).toBeGreaterThan(250);
    await expect(half.screen.getByRole('link', { name: 'Back to lists' })).toBeVisible();
  } finally {
    await destroyList(ana.page, listId);
    await ana.context.close();
  }
});

// ── A repeat in another zone ────────────────────────────────────────────────────

test('in Sydney: the Planner saves the zone, and a weekly repeat ticked moves to the next Monday there, and says so', async ({ browser }, info) => {
  const title = `Sydney ${runName(info)}`;
  const adam = await device(browser, info, 'adam', '/files/', { timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  const listId = await makeList(adam.page, title);
  try {
    const before = (await call<{ zone: string | null }>(adam.page, 'GET', '/api/next/planner/settings')).zone;
    await adam.page.goto('/planner?view=tasks');
    if (before === null) {
      // Never saved: opening the Planner saves this device's zone (rememberZone).
      await expect.poll(async () => (await call<{ zone: string | null }>(adam.page, 'GET', '/api/next/planner/settings')).zone).toBe('Australia/Sydney');
    } else {
      // Saved by an earlier test (the digest's Profile page, in UTC): the device's zone doesn't replace a saved one.
      info.annotations.push({ type: 'zone', description: `adam had saved ${before}; set to Sydney for the repeat` });
      expect((await call<{ zone: string | null }>(adam.page, 'GET', '/api/next/planner/settings')).zone).toBe(before);
      await call(adam.page, 'PUT', '/api/next/planner/settings', { zone: 'Australia/Sydney' });
    }
    const form = adam.page.locator('.planner-add');
    await form.getByRole('textbox', { name: 'New task' }).fill('review every monday 9am');
    await form.getByRole('combobox', { name: 'List' }).selectOption({ label: title });
    await form.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(adam.page.getByText(`Added to ${title}.`)).toBeVisible();
    await expect.poll(async () => (await line(adam.page, listId, (one) => one.text === 'review'))?.repeat ?? '').toBe('FREQ=WEEKLY;BYDAY=MO');
    const first = Date.parse((await line(adam.page, listId, (one) => one.text === 'review'))?.dueAt ?? '');
    // 09:00 on a Monday in Sydney is 22:00 on the Sunday before, in UTC: the day the server used to roll on.
    expect(new Date(first).getUTCDay()).toBe(0);
    expect(new Date(first).getUTCHours()).toBe(22);
    await taskRow(adam.page, 'review', title).getByRole('checkbox', { name: 'Mark “review” done' }).click();
    await expect(adam.page.getByText(/^Done\. It repeats: next Mon/)).toBeVisible();
    await expect.poll(async () => Date.parse((await line(adam.page, listId, (one) => one.text === 'review'))?.dueAt ?? '')).toBe(first + 7 * DAY_MS);
    await expect(taskRow(adam.page, 'review', title).getByRole('checkbox', { name: 'Mark “review” done' })).not.toBeChecked();
  } finally {
    await destroyList(adam.page, listId);
    await adam.context.close();
  }
});

// ── The daily digest ────────────────────────────────────────────────────────────

test('digest: at the minute set in Profile → Notifications, an in-app digest arrives', async ({ browser }, info) => {
  test.setTimeout(360_000);
  const run = runName(info);
  // One digest a day each: whoever hasn't had one today (the kit is reset after the encrypted run).
  const people: Person[] = ['ana', 'ben', 'cleo', 'adam'];
  let who: { name: Person; context: BrowserContext; page: Page } | null = null;
  for (const name of people) {
    const one = await device(browser, info, name, '/files/');
    const today = startOfDay(Date.now());
    if (!(await notices(one.page)).some((notice) => notice.kind === 'planner.digest' && notice.createdAt >= today)) {
      who = { name, ...one };
      break;
    }
    await one.context.close();
  }
  test.skip(who === null, 'everyone had a digest today: reset the kit (scripts/staging/seed.sh --reset) to run this again');
  if (!who) return;
  const listId = await makeList(who.page, `Today ${run}`);
  try {
    // Something due today, theirs: a digest with nothing in it isn't sent.
    await makeLines(who.page, listId, [{ text: 'Send the invoices', dueDate: isoDay(Date.now()), assignees: [who.name] }]);
    await who.page.goto('/profile/notifications');
    const group = who.page.getByRole('group', { name: 'Daily digest' }).or(who.page.locator('section', { has: who.page.getByRole('heading', { name: 'Daily digest' }) }));
    await expect(group.first()).toBeVisible();
    const toggle = who.page.getByRole('switch', { name: 'Send me a daily digest' });
    if (!(await toggle.isChecked())) await toggle.check();
    await expect(toggle).toBeChecked();
    // A minute from now, in this page's zone (UTC).
    const at = new Date(Date.now() + 60_000);
    const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(at);
    const field = who.page.getByRole('combobox', { name: 'At' });
    await field.fill(time);
    await field.press('Enter');
    const email = who.page.getByRole('checkbox', { name: 'Also email me' });
    if (!(await email.isChecked())) await email.check();
    await expect
      .poll(async () => await call<{ digestTime: string | null; digestEmail: boolean; zone: string }>(who.page, 'GET', '/api/next/planner/settings'))
      .toEqual({ digestTime: at.toISOString().slice(11, 16), digestEmail: true, zone: 'UTC' });

    // Within two minutes or so: "Your day: 1 due, 0 overdue", naming the task.
    let digest: Notice | undefined;
    await expect
      .poll(
        async () => {
          digest = (await notices(who.page)).find((notice) => notice.kind === 'planner.digest' && notice.createdAt >= startOfDay(Date.now()));
          return digest?.title ?? '';
        },
        { timeout: 200_000, intervals: [5_000] },
      )
      .toMatch(/^Your day: \d+ due, \d+ overdue$/);
    expect(digest?.body).toContain('Send the invoices');
    expect(digest?.url).toBe('/planner');
    // It shows in the bell's list (on a phone, the Notifications screen under More).
    if (phone(info)) {
      await who.page.goto('/notifications');
    } else {
      await who.page.goto('/planner');
      await who.page.getByRole('button', { name: /^Notifications/ }).first().click();
    }
    await expect(who.page.getByText(digest?.title ?? '').first()).toBeVisible();
    test.info().annotations.push({ type: 'email', description: 'the staging kit has no system SMTP (AIRD_MAIL_SMTP_*), so send_system declines; see docs/build-notes/planner-staging.md' });
  } finally {
    await tryCall(who.page, 'PUT', '/api/next/planner/settings', { digestTime: null, digestEmail: false, zone: 'UTC' });
    await destroyList(who.page, listId);
    await who.context.close();
  }
});

// ── With the flag off ───────────────────────────────────────────────────────────

/**
 * Each Aird worker keeps the flags for 5 s (aird/utils/util.py, _FEATURE_FLAGS_TTL): one /api/me
 * answering with the change doesn't mean the next page load, on another worker, sees it.
 */
const FLAG_CACHE_MS = 6_000;

async function setPlanner(page: Page, on: boolean): Promise<void> {
  await call(page, 'PUT', '/api/admin/flags/planner', { on });
  // Done once /api/me has said so for longer than a worker keeps its copy (any worker that disagrees starts it again).
  let steady = 0;
  await expect
    .poll(
      async () => {
        const flag = (await call<{ flags: Record<string, boolean> }>(page, 'GET', '/api/me')).flags['planner'] ?? false;
        steady = flag === on ? steady || Date.now() : 0;
        return steady > 0 && Date.now() - steady >= FLAG_CACHE_MS;
      },
      { timeout: 30_000, intervals: [500] },
    )
    .toBe(true);
}

test('with the planner flag off, Lists and Polls are as before and /lists stays /lists', async ({ browser }, info) => {
  const adam = await device(browser, info, 'adam', '/files/');
  const ana = await device(browser, info, 'ana', '/files/');
  try {
    await setPlanner(adam.page, false);
    // Every worker follows within seconds.
    await expect.poll(async () => (await call<{ flags: Record<string, boolean> }>(ana.page, 'GET', '/api/me')).flags['planner'] ?? false, { timeout: 30_000 }).toBe(false);
    await ana.page.goto('/lists');
    await expect(ana.page.getByRole('heading', { level: 1, name: 'Lists' })).toBeVisible();
    await expect(ana.page).toHaveURL(/\/lists$/);
    if (!phone(info)) {
      await expect(ana.page.locator('a.shell-nav-item[href="/lists"]')).toBeVisible();
      await expect(ana.page.locator('a.shell-nav-item[href="/polls"]')).toBeVisible();
      await expect(ana.page.locator('a.shell-nav-item[href="/planner"]')).toHaveCount(0);
    }
    // No Planner parts in a list: no task chips, no Board.
    await ana.page.getByRole('navigation', { name: 'Your lists' }).getByRole('link', { name: /Lisbon trip/ }).click();
    await expect(ana.page).toHaveURL(/\/lists\?id=/);
    await expect(ana.page.getByRole('checkbox', { name: /^Mark (not )?done: / }).first()).toBeVisible();
    await expect(ana.page.getByRole('tab', { name: 'Board' })).toHaveCount(0);
    await expect(ana.page.getByRole('button', { name: /^Take “/ })).toHaveCount(0);
    // Polls: the old form (a "several answers" switch, no kinds).
    await ana.page.goto('/polls');
    await expect(ana.page.getByRole('heading', { level: 1, name: 'Polls' })).toBeVisible();
    await expect(ana.page).toHaveURL(/\/polls$/);
    await ana.page.getByRole('button', { name: 'New poll' }).first().click();
    const form = ana.page.getByRole('dialog', { name: 'New poll' });
    await expect(form.getByRole('radio', { name: /^Rank them/ })).toHaveCount(0);
    await form.getByRole('button', { name: 'Cancel' }).click();
    // The Planner's routes answer 404.
    const tasks = await ana.page.request.get('/api/next/planner/tasks', { headers: { Accept: 'application/json' } });
    expect(tasks.status()).toBe(404);
  } finally {
    await setPlanner(adam.page, true);
    await expect.poll(async () => (await call<{ flags: Record<string, boolean> }>(ana.page, 'GET', '/api/me')).flags['planner'] ?? false, { timeout: 30_000 }).toBe(true);
    await adam.context.close();
    await ana.context.close();
  }
});

// ── Encrypted (last: encryption can't be turned off, so the kit is reset after) ──

const SEALED = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;

/** Profile's guide: passphrase, the 24 words, one of them typed back. */
async function turnOnEncryption(page: Page, passphrase: string): Promise<void> {
  await page.goto('/keys/setup');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('Passphrase', { exact: true }).first().click();
  const boxes = page.locator('input[type=password]');
  await boxes.nth(0).fill(passphrase);
  await boxes.nth(1).fill(passphrase);
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText('Save your recovery kit')).toBeVisible({ timeout: 90_000 });
  const words = await page.evaluate(() => {
    const text = document.body.innerText;
    const parts = text.slice(text.indexOf('Save your recovery kit')).split('\n');
    const found: string[] = [];
    for (let at = 0; at < parts.length - 1; at += 1) if (/^\d+$/.test(parts[at] ?? '') && /^[a-z]+$/.test(parts[at + 1] ?? '')) found.push(parts[at + 1] ?? '');
    return found;
  });
  expect(words).toHaveLength(24);
  await page.getByRole('checkbox', { name: 'I wrote the 24 words down' }).check();
  await page.getByRole('button', { name: 'Next' }).click();
  const lead = await page.getByText(/Type word number \d+/).innerText();
  const n = Number(/number (\d+)/.exec(lead)?.[1] ?? '0');
  await page.getByLabel(`Word ${n}`).fill(words[n - 1] ?? '');
  await page.getByRole('button', { name: 'Check' }).click();
  await expect(page.getByText('End-to-end encryption is on')).toBeVisible();
}

test.describe('encrypted', () => {
  test.afterAll(() => {
    // Nobody can turn encryption off again: wipe and seed the kit, keeping the flags on.
    process.env['AIRD_STAGING_FLAGS'] ??= 'planner=1,e2ee=1';
    reseed({ reset: true });
  });

  test('an encrypted list: titles open on the devices, calendars get the plain title or “Aird task”, and someone without encryption is told', async ({ browser }, info) => {
    test.setTimeout(600_000);
    const run = runName(info);
    const title = `Secret plan ${run}`;
    const ana = await device(browser, info, 'ana', '/files/');
    const ben = await device(browser, info, 'ben', '/files/');
    const cleo = await device(browser, info, 'cleo', '/files/');
    const listId = await makeList(ana.page, title, ['ben']);
    const friday = (() => {
      const now = new Date();
      const ahead = (5 - now.getUTCDay() + 7) % 7 || 7;
      return startOfDay(Date.now()) + ahead * DAY_MS;
    })();
    try {
      // A task from before: plain until the list moves.
      const [hall] = await makeLines(ana.page, listId, [{ text: 'Book the hall', dueAt: new Date(friday + 15 * 3_600_000).toISOString(), assignees: ['ben'] }]);
      await expect.poll(async () => (await taskEntry(ben.page, hall ?? '', friday))?.title ?? '').toBe('☐ Book the hall');

      await turnOnEncryption(ana.page, 'ana staging passphrase one');
      await turnOnEncryption(ben.page, 'ben staging passphrase two');
      // ana's device moves the list once both are on: it does so when she opens it.
      await ana.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
      await expect.poll(async () => (await lines(ana.page, listId)).every((one) => SEALED.test(one.text)), { timeout: 90_000 }).toBe(true);
      // The list's own title goes last.
      const record = async () => (await call<{ list: { title: string; e2e?: boolean }[] }>(ana.page, 'POST', '/api/next/lists/get', { type: 'List', account: 'me', ids: [listId] })).list[0];
      await expect.poll(async () => SEALED.test((await record())?.title ?? ''), { timeout: 60_000 }).toBe(true);
      expect((await record())?.e2e).toBe(true);
      await expect(ana.page.getByRole('heading', { name: title })).toBeVisible();
      // The task from before keeps its title in ben's calendar: the move sends it as the calendar title.
      await expect.poll(async () => (await taskEntry(ben.page, hall ?? '', friday))?.title ?? '').toBe('☐ Book the hall');

      // A new task typed on ana's device: sealed, with its plain calendar title.
      await typeNewLine(ana.page, 'pay deposit fri 5pm @ben');
      await expect(ana.page.getByRole('group', { name: 'Read from the words' })).toBeVisible();
      await ana.page.keyboard.press('Enter');
      let deposit: Line | undefined;
      await expect
        .poll(async () => {
          deposit = await line(ana.page, listId, (one) => one.id !== hall && Date.parse(one.dueAt ?? '') === friday + 17 * 3_600_000);
          return deposit?.assignees.map((person) => person.user) ?? [];
        })
        .toEqual(['ben']);
      expect(deposit?.text ?? '').toMatch(SEALED);
      await expect.poll(async () => (await taskEntry(ben.page, deposit?.id ?? '', friday))?.title ?? '').toBe('☐ pay deposit');

      // ben's device opens the titles: My tasks and the calendar's to-do row.
      await ben.page.goto('/planner?view=tasks');
      await expect(ben.page.locator('li.planner-task').filter({ hasText: 'pay deposit' }).filter({ hasText: `in ${title}` })).toBeVisible();
      await expect(ben.page.locator('li.planner-task').filter({ hasText: 'Book the hall' })).toBeVisible();
      await expect(ben.page.locator('li.planner-task').filter({ hasText: 'Empty line' })).toHaveCount(0);
      await ben.page.goto(`/calendar?view=month&date=${isoDay(friday)}`);
      await expect(ben.page.locator('.cal-todo').filter({ hasText: 'pay deposit' }).first()).toBeVisible();

      // Hide task titles in calendars: the entry says "Aird task".
      await ana.page.getByRole('button', { name: 'More for this list' }).click();
      await ana.page.getByRole('menuitem', { name: 'List settings' }).click();
      const settings = ana.page.getByRole('dialog', { name: 'List settings' });
      await settings.getByRole('switch', { name: /^Hide task titles in calendars/ }).check();
      await settings.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(settings).toBeHidden();
      await expect.poll(async () => (await taskEntry(ben.page, deposit?.id ?? '', friday))?.title ?? '').toBe('☐ Aird task');
      // ben's own device still opens it for his Aird calendar.
      await ben.page.reload();
      await expect(ben.page.locator('.cal-todo').filter({ hasText: 'pay deposit' }).first()).toBeVisible();

      // cleo has encryption off and is added: she is told, not shown garbage.
      const added = await call<SetReply>(ana.page, 'POST', '/api/next/lists/set', { type: 'List', account: 'me', update: { [listId]: { participants: ['ben', 'cleo'] } } });
      console.log(`staging: adding cleo to the encrypted list: ${JSON.stringify(added.notUpdated ?? {})}`);
      await cleo.page.goto(`/planner?list=${encodeURIComponent(listId)}`);
      await expect(cleo.page.getByRole('note').filter({ hasText: /end-to-end/i }).first()).toBeVisible();
      await expect(cleo.page.getByText('Turn on end-to-end encryption to open it.')).toBeVisible();
      await expect(cleo.page.locator('body')).not.toContainText('e2e1.');
    } finally {
      await destroyList(ana.page, listId);
      for (const one of [ana, ben, cleo]) await one.context.close();
    }
  });
});
