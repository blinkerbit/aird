// Calendar, Contacts and Booking at phone, tablet and desktop widths: the page
// never scrolls sideways (WCAG 1.4.10 reflow, checked at 320 px; the time grid
// may scroll inside itself), and each screen's main parts are on screen.
import { expect, type Page, test } from '@playwright/test';
import { signIn } from '../staging/auth';
import { stagingBaseURL } from '../staging/kit';
import { switchOn } from './switch-on';

const baseURL = stagingBaseURL();
const tls = baseURL.startsWith('https:');
if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// See calendar.spec.ts: the service worker turns reloads of new-UI pages into 404s for now.
test.use({ timezoneId: 'UTC', locale: 'en-US', serviceWorkers: 'block' });

const SIZES = [
  { name: 'phone', width: 320, height: 640 },
  { name: 'tablet', width: 820, height: 1180 },
  { name: 'desktop', width: 1440, height: 900 },
] as const;

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['calendar', 'contacts', 'booking']));

/** How far the page reaches past the window's right edge, in CSS px (0 when it fits). */
async function sideways(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth));
}

for (const size of SIZES) {
  test(`calendar, contacts and booking fit a ${size.name} (${size.width} px)`, async ({ page }) => {
    // Each test sets its own size, so one browser project is enough.
    test.skip(test.info().project.name !== 'desktop', 'sets its own sizes');
    test.setTimeout(120_000);
    await page.setViewportSize({ width: size.width, height: size.height });
    await signIn(page, 'ana', '/calendar?view=week');
    await expect(page.locator('.cal-views')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'New event' }).filter({ visible: true }).first()).toBeInViewport();
    expect(await sideways(page), 'calendar week').toBe(0);

    await page.goto('/calendar?view=month');
    await expect(page.getByRole('group', { name: 'Month' })).toBeVisible({ timeout: 20_000 });
    expect(await sideways(page), 'calendar month').toBe(0);

    await page.goto('/contacts');
    await expect(page.getByRole('listbox', { name: 'Contacts' })).toBeInViewport({ timeout: 20_000 });
    expect(await sideways(page), 'contacts').toBe(0);

    await page.goto('/booking');
    await expect(page.getByRole('heading', { level: 1, name: 'Booking' })).toBeVisible({ timeout: 20_000 });
    expect(await sideways(page), 'booking').toBe(0);
  });
}
