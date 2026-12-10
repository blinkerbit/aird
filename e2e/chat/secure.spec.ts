// Enhanced Secure Chat between two browsers in the new UI: invite, accept,
// a message each way, end.
import { test } from '@playwright/test';
import { expect, chooseChatUi, composer, seat, send, unique, message, type Seat } from './helpers';

test.describe.configure({ mode: 'serial' });

test.describe('Enhanced Secure Chat', () => {
  let ana: Seat;
  let ben: Seat;

  test.beforeAll(async ({ playwright, browser }, testInfo) => {
    if (testInfo.project.name !== 'desktop') return;
    await chooseChatUi(playwright, ['ana', 'ben'], 1);
    ben = await seat(browser, 'ben', '/chat');
    ana = await seat(browser, 'ana', '/chat');
  });

  test.afterAll(async ({ playwright }, testInfo) => {
    if (testInfo.project.name !== 'desktop') return;
    await ana?.context.close();
    await ben?.context.close();
    await chooseChatUi(playwright, ['ana', 'ben'], null);
  });

  test('invite, accept, talk and end', async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'two browsers: desktop only');
    await ana.page.getByText('Ben Brooks').first().click({ button: 'right' });
    await ana.page.getByRole('menuitem', { name: 'Enhanced Secure Chat' }).click();
    // Ben's list gets the room, marked as a request.
    const invite = ben.page.locator('.chat-row-secure', { hasText: 'ana' });
    await expect(invite).toContainText('Wants an Enhanced Secure Chat', { timeout: 20_000 });
    await invite.click();
    const request = ben.page.getByRole('region', { name: 'Secure Chat request' });
    await request.getByRole('button', { name: 'Accept' }).click();
    await expect(composer(ben.page)).toBeVisible({ timeout: 20_000 });
    await expect(ana.page).toHaveURL(/secure=/, { timeout: 20_000 });
    await expect(composer(ana.page)).toBeVisible({ timeout: 20_000 });

    const secret = unique('only for ben');
    await send(ana.page, secret);
    await expect(message(ben.page, secret)).toBeVisible({ timeout: 20_000 });
    const answer = unique('only for ana');
    await send(ben.page, answer);
    await expect(message(ana.page, answer)).toBeVisible({ timeout: 20_000 });

    await ana.page.getByRole('button', { name: 'End', exact: true }).click();
    await ana.page.getByRole('dialog', { name: 'End this Secure Chat?' }).getByRole('button', { name: 'End' }).click();
    await expect(ana.page).toHaveURL(/\/chat$/);
    await expect(ben.page.getByText(/This Secure Chat has ended|Secure Chat ended/).first()).toBeVisible({ timeout: 20_000 });
  });
});
