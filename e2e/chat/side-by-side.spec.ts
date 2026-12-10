// The old chat page and the new one, open side by side for the same person:
// each shows what the other sent (same wire, same keys in this browser).
import { test } from '@playwright/test';
import { expect, chooseChatUi, composer, directChatId, seat, send, unique, classicMessage, message, type Seat } from './helpers';

test.describe.configure({ mode: 'serial' });

test.describe('old and new chat tabs', () => {
  let ana: Seat;

  test.beforeAll(async ({ playwright, browser }, testInfo) => {
    if (testInfo.project.name !== 'desktop') return;
    await chooseChatUi(playwright, ['ana'], 1);
    ana = await seat(browser, 'ana', '/chat');
  });

  test.afterAll(async ({ playwright }, testInfo) => {
    if (testInfo.project.name !== 'desktop') return;
    await ana?.context.close();
    await chooseChatUi(playwright, ['ana'], null);
  });

  test('a message from each tab shows in the other', async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'two tabs: desktop only');
    const convId = await directChatId(ana.page, 'cleo');
    const fresh = ana.page;
    await fresh.goto(`/chat?c=${convId}`);
    await expect(composer(fresh)).toBeVisible();
    const old = await ana.context.newPage();
    await old.goto(`/chat?ui=old&c=${convId}`);
    const editor = old.locator('#chatEditor');
    await expect(editor).toBeVisible({ timeout: 20_000 });

    const fromNew = unique('from the new tab');
    await send(fresh, fromNew);
    await expect(classicMessage(old, fromNew)).toBeVisible({ timeout: 20_000 });

    const fromOld = unique('from the old tab');
    await editor.click();
    await editor.pressSequentially(fromOld);
    // Enter sends on the classic page. Its Send button sits under the classic
    // dock's round button at this window size (as on main), so a click misses it.
    await editor.press('Enter');
    await expect(message(fresh, fromOld)).toBeVisible({ timeout: 20_000 });
    await old.close();
  });
});
