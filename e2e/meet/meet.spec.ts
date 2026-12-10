import { expect, test } from '@playwright/test';

test('meet opens', async ({ page }) => {
  await page.goto('/meet');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
