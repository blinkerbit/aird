// A call's signalling between two browsers: Ana calls Ben, Ben's page rings
// with the new popup, Ben declines and Ana's call ends. Media never flows
// (staging has no LiveKit server); this checks the call_* messages and the UI.
import { expect, test } from '@playwright/test';
import { chooseChatUi, directChatId, seat, type Seat } from './helpers';

test.describe.configure({ mode: 'serial' });

test.describe('call signalling', () => {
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

  test('ring, decline, ended', async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'two browsers: desktop only');
    const ring = await ana.page.request.get('/api/chat/call-ring', { headers: { Accept: 'application/json' } });
    test.skip(ring.status() === 503, 'calls are not set up on this staging kit (it blanks LIVEKIT_*)');
    const convId = await directChatId(ana.page, 'ben');
    await ben.context.grantPermissions(['microphone']);
    await ana.context.grantPermissions(['microphone']);
    await ana.page.goto(`/chat?c=${convId}`);
    await ana.page.getByRole('button', { name: 'Voice call' }).click();
    const popup = ben.page.getByRole('dialog', { name: 'Incoming voice call' });
    await expect(popup).toBeVisible({ timeout: 20_000 });
    await expect(popup).toContainText('is calling you');
    await popup.getByRole('button', { name: 'Decline' }).click();
    await expect(popup).toBeHidden();
    await expect
      .poll(() => ana.page.evaluate(() => (globalThis as { AirdChatCalls?: { callSnapshot?: () => { phase: string } } }).AirdChatCalls?.callSnapshot?.().phase), { timeout: 20_000 })
      .toBe('idle');
  });
});
