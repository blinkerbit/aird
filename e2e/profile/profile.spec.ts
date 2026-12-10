// Profile end to end on the staging kit, which signs people in through the Aird
// account (Authentik) like example.net: the password change is handed to the
// Aird account and Aird refuses one of its own; ana makes a mail app password,
// proves it on the kit's IMAP, and revokes it; she signs her other devices out.
import { connect } from 'node:tls';
import { expect, type Page, test } from '@playwright/test';
import { signIn, xsrfToken } from '../staging/auth';
import { kitInfo, stagingBaseURL } from '../staging/kit';
import { switchOn } from '../calendar/switch-on';

const baseURL = stagingBaseURL();
// The kit's TLS edge has a certificate from Caddy's internal CA (see staging/smoke.spec.ts).
const tls = baseURL.startsWith('https:');
if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['profile', 'help']));

const quote = (text: string) => `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

/** Whether the kit's IMAP takes this login, the way a mail app signs in. */
function imapLogin(where: string, user: string, password: string): Promise<boolean> {
  const [host = '127.0.0.1', port = '993'] = where.split(':');
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: Number(port), rejectUnauthorized: false });
    let heard = '';
    let asked = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`IMAP at ${where} did not answer in 15 s`));
    }, 15_000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      heard += chunk;
      if (!asked && heard.includes('* OK')) {
        asked = true;
        socket.write(`a1 LOGIN ${quote(user)} ${quote(password)}\r\n`);
        return;
      }
      const answer = /^a1 (OK|NO|BAD)/m.exec(heard);
      if (answer) {
        clearTimeout(timer);
        socket.end('a2 LOGOUT\r\n');
        resolve(answer[1] === 'OK');
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function writeHeaders(page: Page): Promise<Record<string, string>> {
  return { 'X-XSRFToken': await xsrfToken(page.context()), 'Content-Type': 'application/json', Accept: 'application/json' };
}

test('the password changes in the Aird account, and Aird refuses a change of its own', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page, 'ana', '/profile/security');
  await expect(page.getByRole('heading', { name: 'Password and security' })).toBeVisible({ timeout: 20_000 });
  const handOff = page.getByRole('link', { name: /Change it in your Aird account/ });
  await expect(handOff).toBeVisible();
  await expect(handOff).toHaveAttribute('href', /\/if\/flow\/.*password/);
  await expect(page.getByLabel('Current password')).toHaveCount(0);

  const reply = await page.request.post('/api/account/password', {
    headers: await writeHeaders(page),
    data: { current: 'not-her-password', new: 'Another-password-12!' },
  });
  expect(reply.status()).toBe(409);
  expect(((await reply.json()) as { detail?: string }).detail).toBe('managed_by_authentik');
});

test('ana makes a mail app password, sees it once, and revokes it', async ({ page }) => {
  test.setTimeout(90_000);
  const label = `E2E ${test.info().project.name} ${Date.now()}`;
  const address = kitInfo().users.ana.address;
  await signIn(page, 'ana', '/profile/app-passwords');
  try {
    await page.getByRole('textbox', { name: 'Which app or device?' }).fill(label);
    await page.getByRole('button', { name: 'Make it' }).click();

    const made = page.locator('.profile-secret');
    await expect(made).toBeVisible({ timeout: 20_000 });
    await expect(made.getByText("Copy it into the mail app now. It's shown only this once.")).toBeVisible();
    await expect(made.locator('.profile-copy-row', { hasText: 'User name' }).locator('.profile-copy-value')).toHaveText(address);
    const secret = ((await made.locator('.profile-copy-row', { hasText: 'App password' }).locator('.profile-copy-value').textContent()) ?? '').trim();
    expect(secret.length).toBeGreaterThan(8);
    expect(await imapLogin(kitInfo().stalwart.imaps, address, secret), 'IMAP takes the new app password').toBe(true);

    await made.getByRole('button', { name: "I've copied it" }).click();
    await expect(made).toHaveCount(0);
    await expect(page.getByText(secret)).toHaveCount(0);

    const row = page.locator('.settings-item', { hasText: label });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Revoke' }).click();
    const ask = page.getByRole('dialog', { name: 'Revoke this app password?' });
    await ask.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText(`"${label}" is signed out of mail.`)).toBeVisible();
    await expect(row).toHaveCount(0);
  } finally {
    // Leave no app password behind when a step above failed.
    const list = await page.request.get('/api/account/app-passwords', { headers: { Accept: 'application/json' } });
    const items = list.ok() ? ((await list.json()) as { items: { id: string; label: string }[] }).items : [];
    for (const item of items.filter((one) => one.label === label)) {
      await page.request.delete(`/api/account/app-passwords/${encodeURIComponent(item.id)}`, { headers: await writeHeaders(page) });
    }
  }
});

test('ana signs out her other devices', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const other = await browser.newContext({ baseURL, ignoreHTTPSErrors: tls });
  try {
    await signIn(await other.newPage(), 'ana', '/files/');

    await signIn(page, 'ana', '/profile/sessions');
    const list = page.locator('.profile-sessions');
    await expect(list).toBeVisible({ timeout: 20_000 });
    await expect(list.locator('.settings-item.is-current')).toHaveCount(1);
    await expect(list.locator('.settings-item.is-current')).toContainText('This device');
    expect(await list.locator('.settings-item').count()).toBeGreaterThan(1);
    // On this kit, as on example.net, the Aird account can let a device back in.
    await expect(page.getByText(/You sign in with your Aird account\. A device signed out here/)).toBeVisible();

    await page.getByRole('button', { name: 'Sign out everywhere else' }).click();
    await page.getByRole('dialog', { name: 'Sign out everywhere else?' }).getByRole('button', { name: 'Sign out everywhere else' }).click();
    await expect(page.getByText(/^\d+ devices? signed out\.$/)).toBeVisible();
    await expect(list.locator('.settings-item')).toHaveCount(1);

    const left = await page.request.get('/api/account/sessions', { headers: { Accept: 'application/json' } });
    const sessions = ((await left.json()) as { items: { current: boolean }[] }).items;
    expect(sessions.map((one) => one.current)).toEqual([true]);
  } finally {
    await other.close();
  }
});
