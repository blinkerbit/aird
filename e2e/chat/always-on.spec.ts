// Chat on every page: /chat answers HTML even when asked for JSON (with the
// inline user line), the conversation list keeps _me, and the unread dock
// button shows on another section (Meet).
import { test } from '@playwright/test';
import { expect, seat, type Seat } from './helpers';

test.describe.configure({ mode: 'serial' });

test.describe('chat links and always-on', () => {
  let ana: Seat;

  test.beforeAll(async ({ browser }) => {
    ana = await seat(browser, 'ana', '/chat');
  });

  test.afterAll(async () => {
    await ana?.context.close();
  });

  test('/chat answers HTML with the inline user line, and items keep _me', async () => {
    const page = await ana.page.request.get('/chat', { headers: { Accept: 'application/json' } });
    expect(page.ok()).toBe(true);
    expect(page.headers()['content-type']).toContain('text/html');
    expect(await page.text()).toMatch(/window\.__AIRD_CHAT_USER__ = "/);
    const list = await ana.page.request.get('/api/chat/conversations', { headers: { Accept: 'application/json' } });
    const data = (await list.json()) as { conversations: { _me?: string }[] };
    expect(data.conversations.length).toBeGreaterThan(0);
    expect(data.conversations.every((c) => c._me === 'ana')).toBe(true);
  });

  test('the new chat page loads and lists the seeded chats', async () => {
    await ana.page.goto('/chat');
    for (const name of ['Q3 planning', 'Ben Brooks', 'Cleo Chen']) {
      await expect(ana.page.locator('.chat-row-name', { hasText: name }).first()).toBeVisible({ timeout: 20_000 });
    }
  });

  test('the dock opens chat beside another section', async ({}, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'the dock is for wide screens');
    await ana.page.goto('/meet');
    const fab = ana.page.locator('.chat-dock-fab');
    // The earlier test left a chat tile open: the dock stays hidden while one is.
    const tiles = ana.page.locator('[data-tile]');
    await expect(tiles.first()).toBeVisible({ timeout: 20_000 });
    const chatTile = tiles.filter({ has: ana.page.getByRole('listbox', { name: 'Conversations' }) });
    if ((await tiles.count()) > 1) {
      await expect(chatTile).toHaveCount(1, { timeout: 20_000 });
      await expect(fab).toBeHidden();
      await chatTile.first().getByRole('button', { name: 'Close' }).click();
      await expect(chatTile).toHaveCount(0);
    }
    await expect(fab).toBeVisible({ timeout: 20_000 });
    await fab.click();
    await expect(ana.page.getByText('Ben Brooks').first()).toBeVisible({ timeout: 20_000 });
    await ana.page.getByText('Ben Brooks').first().click();
    await expect(ana.page.getByRole('textbox', { name: /^Message / })).toBeVisible();
  });
});
