import { expect, test } from '@playwright/test';

test('chat opens', async ({ page }) => {
  await page.goto('/chat');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
