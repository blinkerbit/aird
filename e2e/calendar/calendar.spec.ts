// Calendar end to end on the staging kit:
// - ana invites ben to a meeting; Stalwart delivers the invitation to ben's
//   calendar; ben says yes from the event card; ana's copy shows his answer.
// - ana makes a weekly event, changes one week only, and the other weeks keep
//   the old title (a JMAP override, not a second event).
// Titles are unique per run, and everything made is deleted afterwards.
import { type Browser, type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test';
import { signIn, xsrfToken } from '../staging/auth';
import { kitInfo, type Person, stagingBaseURL } from '../staging/kit';
import { switchOn } from './switch-on';

const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
const tls = baseURL.startsWith('https:');
if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// Times below are read in UTC, so the week is the same wherever the test runs.
// Until the foundation fixes it: once /sw.js controls a tab, it re-fetches page
// loads with Sec-Fetch-Dest: empty, and the server answers new-UI-only URLs
// with 404 (reported to the foundation). Remove serviceWorkers: 'block' then.
test.use({ timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['calendar']));

const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'];

type Invocation = [string, Record<string, unknown>, string];

interface EventRow {
  readonly id: string;
  readonly title?: string;
  readonly participants?: Record<string, { calendarAddress?: string; participationStatus?: string }>;
  readonly recurrenceRules?: unknown[] | null;
  readonly recurrenceOverrides?: Record<string, { title?: string }> | null;
}

async function jmap(page: Page, methodCalls: Invocation[]): Promise<Invocation[]> {
  const reply = await page.request.post('/api/mail/jmap', {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-XSRFToken': await xsrfToken(page.context()) },
    data: { using: USING, methodCalls },
  });
  expect(reply.ok(), `JMAP ${methodCalls.map(([name]) => name).join(', ')}`).toBe(true);
  return ((await reply.json()) as { methodResponses: Invocation[] }).methodResponses;
}

async function calendarAccount(page: Page): Promise<string> {
  const session = await page.request.get('/api/mail/jmap', { headers: { Accept: 'application/json' } });
  expect(session.ok(), 'Calendar needs the JMAP gateway: AIRD_STAGING_FLAGS with next_shell, calendar and mail_gateway on').toBe(true);
  const { primaryAccounts } = (await session.json()) as { primaryAccounts: Record<string, string> };
  const account = primaryAccounts['urn:ietf:params:jmap:calendars'];
  expect(account, 'a calendar account in the JMAP session').toBeTruthy();
  return account ?? '';
}

/** Events whose title has `text` (Stalwart's text filter), whole (repeats and overrides included). */
async function eventsTitled(page: Page, account: string, text: string): Promise<EventRow[]> {
  const replies = await jmap(page, [
    ['CalendarEvent/query', { accountId: account, filter: { text } }, 'q'],
    ['CalendarEvent/get', { accountId: account, '#ids': { resultOf: 'q', name: 'CalendarEvent/query', path: '/ids' }, properties: null }, 'g'],
  ]);
  const list = (replies[1]?.[1].list ?? []) as EventRow[];
  return list.filter((event) => (event.title ?? '').includes(text));
}

async function destroyTitled(page: Page, text: string): Promise<void> {
  const account = await calendarAccount(page);
  const ids = (await eventsTitled(page, account, text)).map((event) => event.id);
  if (ids.length) await jmap(page, [['CalendarEvent/set', { accountId: account, destroy: ids, sendSchedulingMessages: false }, 'd']]);
}

/** A Wednesday some weeks ahead, YYYY-MM-DD: free of other runs' events, and a weekday everywhere. */
function wednesdayAhead(weeks: number): string {
  const day = new Date();
  day.setUTCHours(12, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() + weeks * 7);
  day.setUTCDate(day.getUTCDate() + ((3 - day.getUTCDay() + 7) % 7));
  return day.toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

async function signedIn(browser: Browser, who: Person, next: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: tls, timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });
  const page = await context.newPage();
  await signIn(page, who, next);
  return { context, page };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
/** An event in the grid: its accessible name starts with the title, then the time. */
const block = (page: Page, title: string): Locator => page.locator('.cal-views').getByRole('button', { name: new RegExp(`^${escape(title)},`, 'u') });

/** New event from the toolbar, side column or phone button: the editor opens at 9:00 on the shown day. */
async function openNewEvent(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'New event' }).filter({ visible: true }).first().click();
  const editor = page.getByRole('dialog', { name: 'New event' });
  await expect(editor).toBeVisible();
  return editor;
}

test('ana invites ben, ben says yes from the card, and ana sees his answer', async ({ browser }) => {
  // Two trips through Stalwart's scheduling (the invitation, then the answer), up to a minute each.
  test.setTimeout(180_000);
  const info = kitInfo();
  const benAddress = info.users.ben.address.toLowerCase();
  const benName = info.users.ben.name;
  const title = `Planning ${Date.now()}`;
  const date = wednesdayAhead(3);
  const ana = await signedIn(browser, 'ana', `/calendar?view=week&date=${date}`);
  const ben = await signedIn(browser, 'ben', `/calendar?view=week&date=${date}`);
  try {
    const anaAccount = await calendarAccount(ana.page);
    const benAccount = await calendarAccount(ben.page);

    // ana: a meeting with ben, sent from the editor.
    const editor = await openNewEvent(ana.page);
    await editor.getByLabel('Title').fill(title);
    const people = editor.getByRole('combobox', { name: 'People' });
    await people.fill(benAddress);
    await expect(ana.page.getByRole('option', { name: new RegExp(escape(benAddress), 'u') }).first()).toBeVisible();
    await people.press('Enter');
    await expect(editor.getByRole('list', { name: 'People' }).getByText(benAddress)).toBeVisible();
    await editor.getByRole('button', { name: 'Save and send' }).click();
    await expect(editor).toBeHidden();
    await expect(block(ana.page, title)).toBeVisible();

    const [made] = await eventsTitled(ana.page, anaAccount, title);
    expect(made, 'the meeting on the server').toBeTruthy();
    const guests = Object.values(made?.participants ?? {}).map((person) => person.calendarAddress?.replace(/^mailto:/iu, '').toLowerCase());
    expect(guests).toContain(benAddress);

    // ben: Stalwart puts the invitation in his calendar.
    await expect.poll(async () => (await eventsTitled(ben.page, benAccount, title)).length, { timeout: 60_000, message: "the invitation in ben's calendar" }).toBe(1);
    await ben.page.reload();
    await block(ben.page, title).click();
    const card = ben.page.getByRole('article', { name: title });
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Yes' }).click();
    await expect(card.getByRole('button', { name: 'Yes', pressed: true })).toBeVisible();

    // ana: ben's answer reaches her copy (iMIP reply, processed by Stalwart).
    await expect
      .poll(
        async () => {
          const [mine] = await eventsTitled(ana.page, anaAccount, title);
          const benEntry = Object.values(mine?.participants ?? {}).find((person) => person.calendarAddress?.toLowerCase() === `mailto:${benAddress}`);
          return benEntry?.participationStatus ?? null;
        },
        { timeout: 60_000, message: "ben's answer on ana's event" },
      )
      .toBe('accepted');
    await ana.page.reload();
    await block(ana.page, title).click();
    const anaCard = ana.page.getByRole('article', { name: title });
    // ana organises (and counts as going); ben's own line says he is going.
    await expect(anaCard.getByRole('listitem').filter({ hasText: benName }).filter({ hasText: 'Going' })).toBeVisible();
  } finally {
    await destroyTitled(ben.page, title).catch(() => undefined);
    await destroyTitled(ana.page, title).catch(() => undefined);
    await ana.context.close();
    await ben.context.close();
  }
});

test('ana makes a weekly event and changes one week only', async ({ browser }) => {
  test.setTimeout(90_000);
  const title = `Weekly sync ${Date.now()}`;
  const moved = `${title} (one week)`;
  const date = wednesdayAhead(5);
  const nextWeek = addDays(date, 7);
  const ana = await signedIn(browser, 'ana', `/calendar?view=week&date=${date}`);
  const { page } = ana;
  try {
    const account = await calendarAccount(page);
    const editor = await openNewEvent(page);
    await editor.getByLabel('Title').fill(title);
    await editor.getByLabel('Repeat').selectOption({ label: 'Every week on Wednesday' });
    await expect(editor.getByText('Every week on Wednesday', { exact: false }).last()).toBeVisible();
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(editor).toBeHidden();
    await expect(block(page, title)).toHaveCount(1);

    // One event on the server, repeating; the next week shows it too.
    const [series] = await eventsTitled(page, account, title);
    expect(series?.recurrenceRules?.length).toBe(1);
    await page.goto(`/calendar?view=week&date=${nextWeek}`);
    await expect(block(page, title)).toHaveCount(1);

    // Change only the first week.
    await page.goto(`/calendar?view=week&date=${date}`);
    await block(page, title).click();
    const card = page.getByRole('article', { name: title });
    await card.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit event' });
    await edit.getByLabel('Title').fill(moved);
    await edit.getByRole('button', { name: 'Save' }).click();
    const scope = page.getByRole('dialog', { name: 'Change which events?' });
    await scope.getByRole('button', { name: /^This event/u }).click();
    await expect(edit).toBeHidden();
    await expect(block(page, moved)).toHaveCount(1);
    await expect(block(page, title)).toHaveCount(0);

    // The next week keeps the old title; the server has one series with one override.
    await page.goto(`/calendar?view=week&date=${nextWeek}`);
    await expect(block(page, title)).toHaveCount(1);
    await expect(block(page, moved)).toHaveCount(0);
    await expect
      .poll(async () => {
        const found = await eventsTitled(page, account, title);
        return found.map((event) => Object.values(event.recurrenceOverrides ?? {}).map((override) => override.title ?? ''));
      })
      .toEqual([[moved]]);
  } finally {
    await destroyTitled(page, title).catch(() => undefined);
    await ana.context.close();
  }
});
