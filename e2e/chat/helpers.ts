// Shared steps for chat's end-to-end tests: give each person their own
// browser, find their direct chat.
import { expect as playwrightExpect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { signIn } from '../staging/auth';
import { stagingBaseURL, type Person } from '../staging/kit';

/**
 * The server is shared with production: a page load or a save can take
 * seconds, so checks wait up to 15 s (the default is 5 s). The specs use this.
 */
export const expect = playwrightExpect.configure({ timeout: 15_000 });

export interface Seat {
  readonly context: BrowserContext;
  readonly page: Page;
}

/** A person in their own browser (own cookies, own chat keys), on `next`. */
export async function seat(browser: Browser, who: Person, next: string): Promise<Seat> {
  const context = await browser.newContext({ baseURL: stagingBaseURL() });
  const page = await context.newPage();
  await signIn(page, who, next);
  return { context, page };
}

export async function directChatId(page: Page, peer: Person): Promise<string> {
  const response = await page.request.get('/api/chat/conversations', { headers: { Accept: 'application/json' } });
  expect(response.ok()).toBe(true);
  const data = (await response.json()) as { conversations: { id: string; kind: string; peer_username: string }[] };
  const found = data.conversations.find((c) => c.kind === 'dm' && c.peer_username === peer);
  if (!found) throw new Error(`no direct chat with ${peer}`);
  return found.id;
}

/** The new chat's message box. */
/**
 * Text inside the open thread's message log. The conversation list previews
 * the newest message too, so a page-wide getByText finds it twice.
 */
export function message(page: Page, text: string | RegExp, options: { readonly exact?: boolean } = {}): Locator {
  return page.getByRole('log', { name: 'Messages' }).getByText(text, options);
}

export function composer(page: Page) {
  return page.getByRole('textbox', { name: /^Message / });
}

export async function send(page: Page, text: string): Promise<void> {
  const box = composer(page);
  await box.fill(text);
  await box.press('Enter');
  await expect(box).toHaveValue('');
}

export function unique(label: string): string {
  return `${label} ${Date.now().toString(36)}`;
}
