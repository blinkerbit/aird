import { expect, test } from '@playwright/test';

test('booking opens', async ({ page }) => {
  await page.goto('/booking');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
