import { expect, test } from '@playwright/test';

test('mail opens', async ({ page }) => {
  await page.goto('/mail');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
