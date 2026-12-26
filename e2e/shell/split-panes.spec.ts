// Reflow depends on a tile's width, not the desktop viewport.
import { expect, type Locator, test } from '@playwright/test';
import { directChatId } from '../chat/helpers';
import { signIn } from '../staging/auth';

async function inside(child: Locator, parent: Locator): Promise<void> {
  await expect(child).toBeVisible();
  const inner = (await child.boundingBox())!;
  const outer = (await parent.boundingBox())!;
  expect(inner.x).toBeGreaterThanOrEqual(outer.x - 1);
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width + 1);
}

test('poll and chat controls fit narrow tiles in a four-pane desktop workspace', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'wide workspace');
  await page.setViewportSize({ width: 1280, height: 860 });
  await signIn(page, 'ana', '/chat');
  const id = await directChatId(page, 'ben');

  // Restore the same saved tree a person gets by splitting two tiles.
  await page.evaluate((chatId) => {
    const leaf = (section: string, path: string) => ({ kind: 'leaf', id: section, section, path });
    const split = (id: string, ratio: number, a: unknown, b: unknown) => ({ kind: 'split', id, axis: 'row', ratio, a, b });
    const tree = split('s1', 0.7,
      split('s2', 0.5, leaf('files', '/files/'), leaf('lists', '/lists')),
      split('s3', 0.5, leaf('polls', '/polls'), leaf('chat', `/chat?c=${chatId}`)));
    localStorage.setItem('aird.next.shell.workspace', JSON.stringify({ v: 1, tree, focused: 'chat' }));
  }, id);
  await page.goto(`/chat?c=${id}`);
  await expect(page.locator('.workspace-tile')).toHaveCount(4);

  const pollHeader = page.locator('.polls-header');
  const newPoll = pollHeader.getByRole('button', { name: 'New poll' });
  await inside(newPoll, pollHeader);
  await expect(newPoll).toBeInViewport({ ratio: 1 });

  const chatHeader = page.locator('.chat-thread-head');
  const who = chatHeader.locator('.chat-thread-who');
  const tools = chatHeader.locator('.chat-thread-tools');
  await inside(who, chatHeader);
  await inside(tools, chatHeader);
  for (const button of await tools.getByRole('button').all()) await inside(button, chatHeader);
  const identity = (await who.boundingBox())!;
  const actions = (await tools.boundingBox())!;
  expect(identity.y + identity.height).toBeLessThanOrEqual(actions.y + 1);

  // A narrow pane no longer reserves a quarter of each message row as whitespace.
  const text = page.locator('.chat-msg-text').filter({ hasText: 'Morning! Did you see the Q3 plan?' }).first();
  await expect(text).toBeVisible({ timeout: 20_000 });
  const bubble = (await text.boundingBox())!;
  const row = (await text.locator('xpath=ancestor::*[contains(@class,"chat-msg-slide")][1]').boundingBox())!;
  expect(bubble.width / row.width).toBeGreaterThan(0.7);
});
