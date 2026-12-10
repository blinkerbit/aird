import { expect, test } from '@playwright/test';

test('contacts opens', async ({ page }) => {
  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
