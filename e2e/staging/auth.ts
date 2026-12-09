// Sign in as a seeded person through the fake Authentik, the way a browser does
// on the live edge: the edge's forward_auth vouches for the person, and Aird
// signs them in from the X-authentik-* headers. No password is involved.
import type { APIRequestContext, BrowserContext, Page } from '@playwright/test';
import type { Outsider, Person } from './kit';

function loginPath(who: Person | Outsider, next: string): string {
  return `/__staging/login?user=${encodeURIComponent(who)}&rd=${encodeURIComponent(next)}`;
}

/** Sign `page` in as `who` and land on `next` (default /files/). */
export async function signIn(page: Page, who: Person | Outsider = 'ana', next = '/files/'): Promise<void> {
  const response = await page.goto(loginPath(who, next));
  if (!response) throw new Error(`signIn(${who}): no response`);
  if (new URL(page.url()).pathname === '/login') {
    throw new Error(`signIn(${who}): Aird showed its login form; is the kit up and seeded?`);
  }
}

/** Sign an API request context in as `who` (cookies stay in the context). */
export async function signInRequest(request: APIRequestContext, who: Person = 'ana'): Promise<void> {
  const response = await request.get(loginPath(who, '/files/'));
  if (!response.ok()) throw new Error(`signInRequest(${who}): HTTP ${response.status()}`);
}

/** Sign out like a person does (Aird's /logout), then drop any fake-Authentik cookies left. */
export async function signOut(page: Page): Promise<void> {
  await page.goto('/logout');
  await page.goto('/__staging/logout');
}

/** The XSRF token Aird set; send it as X-XSRFToken on every write. */
export async function xsrfToken(context: BrowserContext | APIRequestContext): Promise<string> {
  const state = await context.storageState();
  const cookie = state.cookies.find((c) => c.name === '_xsrf');
  if (!cookie) throw new Error('no _xsrf cookie yet: open an Aird page first');
  return cookie.value;
}
