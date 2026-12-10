// No serious accessibility problems (axe, WCAG 2.x A and AA) on the signed-in
// Calendar, Contacts and Booking screens, in the light and dark themes: the
// week and month, the editor, an event's card, the contacts list, a person's
// page and its editor, and the booking pages. The guest booking pages are
// checked in booking.spec.ts, step by step.
import { expect, test } from '@playwright/test';
import { signIn } from '../staging/auth';
import { stagingBaseURL } from '../staging/kit';
import { expectAccessible, seriousProblems, setTheme } from './a11y';
import { switchOn } from './switch-on';

const baseURL = stagingBaseURL();
const tls = baseURL.startsWith('https:');
if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// See calendar.spec.ts: the service worker turns reloads of new-UI pages into 404s for now.
test.use({ timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['calendar', 'contacts', 'booking']));

/** The kit's dialogs are <dialog> elements; sheets and popovers may use the role. */
const DIALOG = 'dialog[open], [role="dialog"]';

/** Next Wednesday, YYYY-MM-DD: the seeded standup repeats on weekdays. */
function nextWednesday(): string {
  const day = new Date();
  day.setUTCHours(12, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() + 7 + ((3 - day.getUTCDay() + 7) % 7));
  return day.toISOString().slice(0, 10);
}

test('the calendar has no serious accessibility problems', async ({ page }) => {
  test.setTimeout(120_000);
  const date = nextWednesday();
  await signIn(page, 'ana', `/calendar?view=week&date=${date}`);
  const views = page.locator('.cal-views');
  await expect(views).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.cal-loading')).toHaveCount(0, { timeout: 20_000 });
  const problems: string[] = [];
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    problems.push(...(await seriousProblems(page, `${theme} week`)));
  }
  await setTheme(page, 'light');

  // The editor.
  await page.getByRole('button', { name: 'New event' }).filter({ visible: true }).first().click();
  const editor = page.getByRole('dialog', { name: 'New event' });
  await expect(editor).toBeVisible();
  problems.push(...(await seriousProblems(page, 'editor', DIALOG)));
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();

  // An event's card: the first event shown.
  const first = views.locator('.cal-ev').first();
  if (await first.count()) {
    await first.click();
    await expect(page.getByRole('article')).toBeVisible();
    problems.push(...(await seriousProblems(page, 'event card', 'article')));
    await page.keyboard.press('Escape');
  }

  // The month.
  await page.goto(`/calendar?view=month&date=${date}`);
  await expect(page.getByRole('group', { name: 'Month' })).toBeVisible({ timeout: 20_000 });
  problems.push(...(await seriousProblems(page, 'month')));
  expect(problems).toEqual([]);
});

test('contacts have no serious accessibility problems', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page, 'ana', '/contacts');
  const list = page.getByRole('listbox', { name: 'Contacts' });
  await expect(list).toBeVisible({ timeout: 20_000 });
  const problems: string[] = [];
  for (const theme of ['light', 'dark']) {
    await setTheme(page, theme);
    problems.push(...(await seriousProblems(page, `${theme} list`)));
  }
  await setTheme(page, 'light');
  await list.getByRole('option', { name: /Priya Nair/ }).click();
  await expect(page.getByRole('article', { name: 'Priya Nair' })).toBeVisible();
  problems.push(...(await seriousProblems(page, 'person')));
  await page.getByRole('article', { name: 'Priya Nair' }).getByRole('button', { name: 'Edit contact' }).click();
  await expect(page.getByRole('dialog', { name: 'Edit Priya Nair' })).toBeVisible();
  problems.push(...(await seriousProblems(page, 'contact editor', DIALOG)));
  await page.keyboard.press('Escape');
  expect(problems).toEqual([]);
});

test('booking has no serious accessibility problems', async ({ page }) => {
  await signIn(page, 'ana', '/booking');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 20_000 });
  await expectAccessible(page, 'booking');
});
