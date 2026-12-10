// Shared steps for chat's end-to-end tests: switch people to the new chat,
// give each person their own browser, find their direct chat.
import { expect as playwrightExpect, type Browser, type BrowserContext, type Locator, type Page, type PlaywrightWorkerArgs } from '@playwright/test';
import { signIn, signInRequest, xsrfToken } from '../staging/auth';
import { stagingBaseURL, type Person } from '../staging/kit';

/**
 * The server is shared with production: a page load or a save can take
 * seconds, so checks wait up to 15 s (the default is 5 s). The specs use this.
 */
export const expect = playwrightExpect.configure({ timeout: 15_000 });

type Playwright = PlaywrightWorkerArgs['playwright'];

/** Set people's switch for a section as an admin (1 new, 0 old, null back to the default). */
export async function chooseUi(playwright: Playwright, section: string, people: readonly Person[], mode: 0 | 1 | null): Promise<void> {
  const admin = await playwright.request.newContext({ baseURL: stagingBaseURL() });
  try {
    await signInRequest(admin, 'adam');
    // Any page sets the _xsrf cookie.
    await admin.get('/api/me');
    const token = await xsrfToken(admin);
    for (const who of people) {
      const response = await admin.put(`/api/ui-next/${section}/people/${who}`, { data: { mode }, headers: { 'X-XSRFToken': token } });
      if (!response.ok()) throw new Error(`${section} switch for ${who}: HTTP ${response.status()} ${await response.text()}`);
    }
  } finally {
    await admin.dispose();
  }
}

export function chooseChatUi(playwright: Playwright, people: readonly Person[], mode: 0 | 1 | null): Promise<void> {
  return chooseUi(playwright, 'chat', people, mode);
}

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

/** The same on the classic chat page. */
export function classicMessage(page: Page, text: string): Locator {
  return page.locator('#chatMessages').getByText(text);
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
