// The kit gallery at /dev/kit (staging only), driven in a real browser: the
// checks a unit test can't make, such as layering over modal dialogs, wrapping,
// and what the page looks like at phone width.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from '../staging/auth';

// The gallery is a section of the app, so it needs a signed-in person; the
// edge sends anyone else to sign in (where an h1 "Sign in" would pass for it).
async function openGallery(page: Page): Promise<void> {
  await signIn(page, 'ana', '/dev/kit');
  await expect(page).toHaveURL(/\/dev\/kit$/);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
}

const desktopOnly = (name: string) => test.skip(name !== 'desktop', 'desktop layout');
const phoneOnly = (name: string) => test.skip(name !== 'phone', 'phone layout');

// Aird's themes (web/src/kit/tokens THEMES).
const THEMES = ['light', 'dark', 'neon', 'neonlight', 'midnight', 'nord', 'dracula', 'cyberpunk', 'retro', 'autumn', 'rainbow', 'lumen', 'superviolet', 'supervioletlight', 'optic', 'opticdark'];

async function seriousProblems(page: Page, where: string, include?: string): Promise<string[]> {
  await settle(page);
  const builder = new AxeBuilder({ page });
  if (include) builder.include(include);
  const results = await builder.analyze();
  return results.violations
    .filter((item) => item.impact === 'serious' || item.impact === 'critical')
    .map((item) => `${where} ${item.id}: ${item.nodes.map((node) => node.target.join(' ')).join(', ')}`);
}

/**
 * Let what just opened finish arriving. Menus and popovers fade in (120 ms),
 * and axe measures colours as painted, so text caught mid-fade reads as too
 * faint. Waits for every animation that ends (not spinners), at most 2 s,
 * then two painted frames.
 */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const ends = (animation: Animation) => Number.isFinite(Number(animation.effect?.getComputedTiming().endTime));
    const finished = document.getAnimations().filter(ends).map((animation) => animation.finished.catch(() => undefined));
    await Promise.race([Promise.all(finished), new Promise((done) => setTimeout(done, 2000))]);
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
}

async function setTheme(page: Page, theme: string): Promise<void> {
  await page.evaluate((name) => document.documentElement.setAttribute('data-theme', name), theme);
}

test('shows every block', async ({ page }) => {
  await openGallery(page);
  await expect(page.getByRole('heading', { level: 2 })).toHaveText([
    'Buttons',
    'Feedback',
    'Menus, dialogs, tooltips',
    'Inputs',
    'Lists and trees',
    'People and tags',
    'Search and layout',
  ]);
});

test('has no serious accessibility problems', async ({ page }) => {
  await openGallery(page);
  expect(await seriousProblems(page, 'page')).toEqual([]);
});

test('stays readable in every theme, with rows selected and toasts showing', async ({ page }) => {
  desktopOnly(test.info().project.name);
  test.setTimeout(140_000);
  await openGallery(page);
  const list = page.getByRole('listbox', { name: '10,000 rows' });
  await list.focus();
  await page.keyboard.press('Shift+ArrowDown');
  const problems: string[] = [];
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await page.getByRole('button', { name: 'Error toast' }).click();
    await page.getByRole('button', { name: 'Success toast' }).click();
    problems.push(...(await seriousProblems(page, theme)));
  }
  expect(problems).toEqual([]);
});

test('menus, dialogs and calendars stay readable in every theme', async ({ page }) => {
  desktopOnly(test.info().project.name);
  test.setTimeout(140_000);
  await openGallery(page);
  const problems: string[] = [];
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await page.getByRole('button', { name: 'More actions' }).click();
    problems.push(...(await seriousProblems(page, `${theme} menu`, '[role="menu"]')));
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Dialog', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Snooze until' });
    await dialog.getByRole('button', { name: 'Open calendar' }).click();
    await expect(dialog.getByRole('grid')).toBeVisible();
    problems.push(...(await seriousProblems(page, `${theme} dialog`, 'dialog[open]')));
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
  expect(problems).toEqual([]);
});

test('a button shows progress, then success', async ({ page }) => {
  await openGallery(page);
  const save = page.getByRole('button', { name: 'Save (works)' });
  await save.click();
  await expect(save).toHaveAttribute('aria-busy', 'true');
  await expect(save).toHaveAttribute('data-phase', 'done');
  await expect(save).toHaveAttribute('data-phase', 'idle');
});

test('a menu opens from the keyboard and gives focus back on Escape', async ({ page }) => {
  await openGallery(page);
  const trigger = page.getByRole('button', { name: 'More actions' });
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Reply/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('pickers inside a dialog open above it and take presses', async ({ page }) => {
  await openGallery(page);
  await page.getByRole('button', { name: 'Dialog', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Snooze until' });
  await expect(dialog).toBeVisible();

  await dialog.getByRole('button', { name: 'Open calendar' }).click();
  await page.getByRole('button', { name: 'Tomorrow' }).click();
  await expect(dialog.getByLabel('Date')).not.toHaveValue('');

  const time = dialog.getByRole('combobox', { name: 'Time' });
  await time.click();
  await page.getByRole('option', { name: '9:00 AM', exact: true }).click();
  await expect(time).toHaveValue('9:00 AM');
  // Still open: the presses went to the pickers, not the backdrop.
  await expect(dialog).toBeVisible();
});

test('a toast stays visible and usable over a dialog', async ({ page }) => {
  desktopOnly(test.info().project.name);
  await openGallery(page);
  await page.getByRole('button', { name: 'Toast with undo' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByRole('dialog', { name: /Delete 3 conversations/ })).toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByText('Undone.')).toBeVisible();
});

test('recipient chips wrap inside the field', async ({ page }) => {
  await openGallery(page);
  const to = page.getByRole('combobox', { name: 'To' });
  for (const name of ['ana', 'zoe@example.com', 'ben']) {
    await to.fill(name);
    await expect(page.getByRole('listbox', { name: 'To' })).toBeVisible();
    await to.press('Enter');
  }
  const box = await page.locator('.kit-picker').boundingBox();
  await expect(page.locator('.kit-picker').getByRole('button', { name: /^Remove / })).toHaveCount(3);
  const input = await to.boundingBox();
  expect(box && input).toBeTruthy();
  if (!box || !input) return;
  expect(input.y + input.height).toBeLessThanOrEqual(box.y + box.height);
});

test('Shift+Arrow selects a range from the cursor', async ({ page }) => {
  desktopOnly(test.info().project.name);
  await openGallery(page);
  const list = page.getByRole('listbox', { name: '10,000 rows' });
  await list.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(list.getByRole('option', { selected: true })).toHaveCount(3);
  await expect(page.getByText('3 selected')).toBeVisible();
});

test('on a phone the sheet rises from the bottom edge', async ({ page }) => {
  phoneOnly(test.info().project.name);
  await openGallery(page);
  await page.getByRole('button', { name: 'Sheet' }).click();
  const sheet = page.getByRole('dialog', { name: 'Quick actions' });
  await expect(sheet).toBeVisible();
  const box = await sheet.locator('.kit-dialog-box').boundingBox();
  const height = page.viewportSize()?.height ?? 0;
  expect(box).toBeTruthy();
  if (box) expect(Math.abs(box.y + box.height - height)).toBeLessThan(2);
});

test('on a phone nothing makes the page scroll sideways', async ({ page }) => {
  phoneOnly(test.info().project.name);
  await openGallery(page);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
