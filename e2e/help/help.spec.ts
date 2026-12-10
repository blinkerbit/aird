// Help end to end on the staging kit: ana opens /help, sees this server's mail
// settings, and its link takes her to the right Profile page.
import { expect, test } from '@playwright/test';
import { signIn } from '../staging/auth';
import { kitInfo, stagingBaseURL } from '../staging/kit';
import { switchOn } from '../calendar/switch-on';

const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
if (baseURL.startsWith('https:')) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['profile', 'help']));

test("help shows this server's mail settings", async ({ page }) => {
  test.setTimeout(60_000);
  // /help is public, like on example.net: the edge passes it without the Aird
  // account's headers, so a browser needs its Aird session before it opens Help.
  await signIn(page, 'ana', '/files/');
  await page.goto('/help');
  await expect(page.getByRole('heading', { level: 1, name: 'Help' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Your mailbox' })).toBeVisible();
  await expect(page.getByText(kitInfo().users.ana.address).first()).toBeVisible();
  await expect(page.locator('.help-screen').getByText('Webmail')).toHaveCount(0);

  await page.getByRole('link', { name: 'Make an app password' }).click();
  await expect(page).toHaveURL(/\/profile\/app-passwords$/);
  await expect(page.getByRole('heading', { name: 'Mail app passwords' }).first()).toBeVisible();
});
