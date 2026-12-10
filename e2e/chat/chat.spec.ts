// Normal chat between two browsers in the new UI: an encrypted message each
// way, read receipts, a reply, a reaction, an edit and typing.
import { test } from '@playwright/test';
import { expect, chooseChatUi, directChatId, composer, seat, send, unique, message, type Seat } from './helpers';

test.describe.configure({ mode: 'serial' });

test.describe('chat between two people', () => {
  let ana: Seat;
  let ben: Seat;
  let convId = '';

  test.beforeAll(async ({ playwright, browser }) => {
    await chooseChatUi(playwright, ['ana', 'ben'], 1);
    // Ben first, so his chat key is published before Ana writes.
    ben = await seat(browser, 'ben', '/chat');
    ana = await seat(browser, 'ana', '/chat');
    convId = await directChatId(ana.page, 'ben');
  });

  test.afterAll(async ({ playwright }) => {
    await ana?.context.close();
    await ben?.context.close();
    await chooseChatUi(playwright, ['ana', 'ben'], null);
  });

  test('a message each way, decrypted, with "Seen"', async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'two browsers: desktop only');
    await ben.page.goto(`/chat?c=${convId}`);
    await ana.page.goto(`/chat?c=${convId}`);
    await expect(composer(ana.page)).toBeVisible();
    const hello = unique('hello from ana');
    await send(ana.page, hello);
    await expect(message(ben.page, hello)).toBeVisible({ timeout: 20_000 });
    await expect(message(ana.page, 'Seen', { exact: true })).toBeVisible({ timeout: 15_000 });
    const back = unique('hi ana');
    await send(ben.page, back);
    await expect(message(ana.page, back)).toBeVisible({ timeout: 20_000 });
  });

  test('reply, react, edit and typing reach the other side', async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'two browsers: desktop only');
    const question = unique('lunch?');
    await send(ana.page, question);
    const bubble = ben.page.locator('.chat-msg', { hasText: question });
    await expect(bubble).toBeVisible({ timeout: 20_000 });
    await bubble.hover();
    await bubble.getByRole('button', { name: 'Reply' }).click();
    await expect(ben.page.locator('.chat-contextbar', { hasText: 'Replying to' })).toContainText(question);
    await composer(ben.page).pressSequentially('sure');
    await expect(ana.page.getByText(/Ben.* is typing…/)).toBeVisible({ timeout: 10_000 });
    await composer(ben.page).press('Enter');
    const reply = ana.page.locator('.chat-msg', { hasText: 'sure' }).last();
    await expect(reply.locator('.chat-quote')).toContainText(question, { timeout: 20_000 });
    await reply.hover();
    await reply.getByRole('button', { name: 'React with 👍' }).click();
    await expect(ben.page.locator('.chat-msg', { hasText: 'sure' }).last().locator('.chat-reaction')).toContainText('👍', { timeout: 15_000 });
    // Ben's reply quotes the question, so name whose message is meant.
    const mine = ana.page.locator('.chat-msg-mine', { hasText: question });
    await mine.click({ button: 'right' });
    await ana.page.getByRole('menuitem', { name: 'Edit' }).click();
    const edited = `${question} (edited)`;
    await composer(ana.page).fill(edited);
    await composer(ana.page).press('Enter');
    // The quote in Ben's reply follows the edit too; the edited message is Ana's.
    const theirs = ben.page.locator('.chat-msg-theirs', { hasText: edited });
    await expect(theirs).toBeVisible({ timeout: 20_000 });
    await expect(theirs.getByText('edited', { exact: true })).toBeVisible();
  });

  test('the list and thread on a phone', async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'phone', 'phone layout');
    await ana.page.setViewportSize({ width: 412, height: 915 });
    await ana.page.goto('/chat');
    await ana.page.getByText('Ben Brooks').first().click();
    await expect(composer(ana.page)).toBeVisible();
    await ana.page.getByRole('button', { name: 'Back to conversations' }).click();
    await expect(ana.page.getByRole('searchbox', { name: 'Filter conversations' })).toBeVisible();
  });
});
