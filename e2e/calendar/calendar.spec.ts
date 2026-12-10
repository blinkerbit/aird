import { expect, test } from '@playwright/test';

test('calendar opens', async ({ page }) => {
  await page.goto('/calendar');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
