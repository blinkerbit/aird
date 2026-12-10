// The new Mail end to end on this checkout's staging kit, between the seeded
// people: mail with attachments, rules on new and existing mail, undo send and
// send later, and a new-mail notification opening the right message.
// Each run tags its subjects, so mail from earlier runs never matches.
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import type { Person } from '../staging/kit';
import { address, Jmap, L, newMailForEveryone, openMail, R, runTag, secondsFromNow } from './helpers';

// One flow at a time: they share the seeded mailboxes. Mail moves between
// real accounts here, and the server also runs production: allow minutes.
test.describe.configure({ mode: 'serial', timeout: 240_000 });

// When the new Mail was switched on for everyone by this run (0: it already was).
let switchedOnAt = 0;

test.beforeAll(async ({ browser }) => {
  switchedOnAt = await newMailForEveryone(browser);
});

function desktopOnly(info: { project: { name: string } }): void {
  test.skip(info.project.name !== 'desktop', 'a desktop flow; the phone layout has its own test');
}

const open: BrowserContext[] = [];

test.afterEach(async () => {
  await Promise.all(open.splice(0).map((context) => context.close()));
});

async function personPage(browser: Browser, who: Person, url = '/mail'): Promise<Page> {
  const context = await browser.newContext();
  open.push(context);
  const page = await context.newPage();
  await openMail(page, who, url);
  return page;
}

async function startMessage(page: Page, to: string, subject: string, body: string): Promise<Locator> {
  await page.getByRole('button', { name: L('compose.new') }).first().click();
  const composer = page.getByRole('region', { name: L('compose.newTitle') });
  await expect(composer).toBeVisible();
  const toField = composer.getByRole('combobox', { name: L('compose.to'), exact: true });
  await toField.fill(`${to},`);
  await expect(composer.getByRole('list', { name: L('compose.to'), exact: true }).getByText(to)).toBeVisible();
  await composer.getByRole('textbox', { name: L('compose.subject') }).fill(subject);
  const editor = composer.getByRole('textbox', { name: L('compose.body') });
  await editor.click();
  await editor.pressSequentially(body);
  return composer;
}

function toastWith(page: Page, text: string | RegExp): Locator {
  return page.getByRole('status').filter({ hasText: text });
}

// A 1×1 PNG.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('ana sends ben mail with attachments, and ben previews them', async ({ browser }, info) => {
  desktopOnly(info);
  const subject = `Quarterly figures ${runTag()}`;
  const ana = await personPage(browser, 'ana');
  const composer = await startMessage(ana, address('ben'), subject, 'Figures attached, and the chart.');
  await composer.locator('input[type=file]').setInputFiles([
    { name: 'figures.txt', mimeType: 'text/plain', buffer: Buffer.from('Revenue 42\nCosts 17\n') },
    { name: 'chart.png', mimeType: 'image/png', buffer: PIXEL },
  ]);
  const uploads = composer.getByRole('list', { name: L('compose.attachments') });
  await expect(uploads.getByText('figures.txt')).toBeVisible();
  await expect(uploads.getByText('chart.png')).toBeVisible();
  await expect(uploads.locator('progress')).toHaveCount(0, { timeout: 30_000 });
  await composer.getByRole('button', { name: L('compose.send'), exact: true }).click();
  await expect(toastWith(ana, L('compose.sent'))).toBeVisible();
  await expect(composer).toBeHidden();

  // Ben's copy arrives (after the undo window) and opens in his Mail.
  const ben = await personPage(browser, 'ben');
  const benMail = await Jmap.open(ben);
  await benMail.arrives(subject, (await benMail.folder('inbox')) ?? undefined);
  const row = ben.getByRole('row').filter({ hasText: subject });
  await expect(async () => {
    if (!(await row.isVisible())) await ben.reload();
    await expect(row).toBeVisible({ timeout: 5000 });
  }).toPass({ timeout: 60_000 });
  await row.click();
  await expect(ben.getByRole('heading', { name: subject })).toBeVisible();
  const card = ben.locator('.mail-attachment').filter({ hasText: 'figures.txt' });
  await expect(card).toBeVisible();
  await expect(ben.locator('.mail-attachment').filter({ hasText: 'chart.png' })).toBeVisible();

  // A text attachment previews in a dialog, without leaving the message.
  await card.locator('.mail-attachment-main').click();
  const preview = ben.getByRole('dialog');
  await expect(preview.getByText('Revenue 42')).toBeVisible();
  await ben.keyboard.press('Escape');
  await expect(preview).toBeHidden();

  // Ana's copy is in her Sent folder.
  const anaMail = await Jmap.open(ana);
  await anaMail.arrives(subject, (await anaMail.folder('sent')) ?? undefined);
});

test('a rule files mail already there and mail that comes later', async ({ browser }, info) => {
  desktopOnly(info);
  const tag = runTag();
  const folderName = `Receipts ${tag}`;
  const ruleName = `Receipts ${tag}`;
  const first = `Receipt ${tag} one`;
  const second = `Receipt ${tag} two`;

  const benPage = await personPage(browser, 'ben');
  const ben = await Jmap.open(benPage);
  const ana = await personPage(browser, 'ana', '/mail/settings/rules');
  const anaMail = await Jmap.open(ana);
  const inbox = (await anaMail.folder('inbox')) ?? '';
  const folder = await anaMail.makeFolder(folderName);

  // Mail that is already there before the rule exists.
  await ben.send(address('ana'), first, 'Thank you for your order.');
  await anaMail.arrives(first, inbox);

  try {
    await ana.reload();
    await ana.getByRole('button', { name: L('rules.new') }).click();
    await ana.getByRole('menuitem', { name: L('rules.newBlank') }).click();
    const editor = ana.getByRole('dialog', { name: L('rules.newTitle') });
    await expect(editor).toBeVisible();
    await editor.getByRole('textbox', { name: L('rules.name'), exact: true }).fill(ruleName);
    await editor.getByRole('combobox', { name: L('rules.queryLabel') }).fill(`subject:"Receipt ${tag}"`);
    await editor.getByRole('combobox', { name: L('rules.moveTo') }).selectOption({ label: folderName });
    await editor.getByRole('combobox', { name: L('rules.runOn') }).selectOption({ label: L('rules.runAll') });
    await editor.getByRole('button', { name: L('rules.save') }).click();
    await expect(toastWith(ana, L('rules.created', { name: ruleName }))).toBeVisible();
    await expect(toastWith(ana, R('rules.ran'))).toBeVisible({ timeout: 30_000 });
    await expect(ana.getByText(ruleName).first()).toBeVisible();

    // The existing message moved; a new one is filed by the server on delivery.
    await anaMail.arrives(first, folder, 30_000);
    expect(await anaMail.find(first, inbox)).toEqual([]);
    await ben.send(address('ana'), second, 'Another order.');
    await anaMail.arrives(second, folder);
    expect(await anaMail.find(second, inbox)).toEqual([]);
  } finally {
    await anaMail.deleteRule(ruleName);
  }
});

test('undo send keeps the message, and send later waits until cancelled', async ({ browser }, info) => {
  desktopOnly(info);
  const tag = runTag();
  const undone = `Second thoughts ${tag}`;
  const later = `Tomorrow's agenda ${tag}`;
  const ana = await personPage(browser, 'ana');
  const anaMail = await Jmap.open(ana);
  const drafts = (await anaMail.folder('drafts')) ?? '';

  // Undo send: the message comes back to Drafts and never reaches ben.
  let composer = await startMessage(ana, address('ben'), undone, 'Actually, never mind.');
  await composer.getByRole('button', { name: L('compose.send'), exact: true }).click();
  const sent = toastWith(ana, L('compose.sent'));
  await expect(sent).toBeVisible();
  await sent.getByRole('button', { name: 'Undo' }).click();
  await expect(toastWith(ana, L('compose.unsent'))).toBeVisible();
  await anaMail.arrives(undone, drafts, 20_000);

  // Send later: it waits in Scheduled, and "Don't send" brings it back to Drafts.
  composer = await startMessage(ana, address('ben'), later, 'Items for tomorrow.');
  await composer.getByRole('button', { name: L('later.menu') }).click();
  await ana.getByRole('menuitem', { name: new RegExp(`^${L('later.tomorrowMorning')}`) }).click();
  await expect(toastWith(ana, R('compose.scheduled'))).toBeVisible();
  await ana.getByRole('link', { name: L('view.scheduled') }).first().click();
  const item = ana.locator('.mail-scheduled-item').filter({ hasText: later });
  await expect(item).toBeVisible({ timeout: 20_000 });
  await item.getByRole('button', { name: L('scheduled.cancel') }).click();
  await expect(toastWith(ana, L('scheduled.canceled'))).toBeVisible();
  await expect(item).toBeHidden();
  await anaMail.arrives(later, drafts, 20_000);

  // Neither reached ben.
  const ben = await personPage(browser, 'ben');
  const benMail = await Jmap.open(ben);
  expect(await benMail.find(undone)).toEqual([]);
  expect(await benMail.find(later)).toEqual([]);
  await anaMail.forgetSubjects([undone, later]);
});

test('a new-mail notification opens that message', async ({ browser }, info) => {
  desktopOnly(info);
  const subject = `Lunch on Friday ${runTag()}`;
  // The mail bridge picks up people whose Mail was just switched on within its 30 s reconcile.
  const settled = switchedOnAt + 45_000 - Date.now();
  if (switchedOnAt && settled > 0) await new Promise((resolve) => setTimeout(resolve, settled));
  const ana = await personPage(browser, 'ana');
  const benPage = await personPage(browser, 'ben');
  const ben = await Jmap.open(benPage);
  await ben.send(address('ana'), subject, 'Are you free?');

  // The live notice shows in ana's open Mail; Open goes to the message.
  const notice = toastWith(ana, subject);
  await expect(notice).toBeVisible({ timeout: 60_000 });
  await notice.getByRole('button', { name: L('notice.open') }).click();
  await expect(ana).toHaveURL(/[?&]email=/);
  await expect(ana.getByRole('heading', { name: subject })).toBeVisible();

  // The same link from a push notification, opened cold in a new tab.
  const link = new URL(ana.url());
  const fresh = await personPage(browser, 'ana', `${link.pathname}${link.search}`);
  await expect(fresh.getByRole('heading', { name: subject })).toBeVisible();
});

test('the cached inbox shows within 300 ms of start', async ({ browser }, info) => {
  desktopOnly(info);
  // The first visit fills the cache; the reload shows the inbox from it.
  const ana = await personPage(browser, 'ana');
  await expect(ana.getByRole('row').first()).toBeVisible({ timeout: 60_000 });
  await ana.reload();
  await expect(ana.getByRole('row').first()).toBeVisible({ timeout: 60_000 });
  const ms = await ana.evaluate(() => {
    const mark = performance.getEntriesByName('aird:mail:rows')[0];
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    // From the end of HTML parsing, when the shell's module script starts.
    return mark && nav ? Math.round(mark.startTime - nav.domInteractive) : null;
  });
  console.log(`cached inbox on screen ${String(ms)} ms after the shell started`);
  expect(ms).not.toBeNull();
  expect(ms ?? Infinity).toBeLessThan(300);
});

/** Wait for a list row, reloading if the new mail hasn't shown yet. */
async function rowFor(page: Page, subject: string): Promise<Locator> {
  const row = page.getByRole('row').filter({ hasText: subject });
  await expect(async () => {
    if (!(await row.isVisible())) await page.reload();
    await expect(row).toBeVisible({ timeout: 5000 });
  }).toPass({ timeout: 60_000 });
  return row;
}

test('a conversation reads oldest first, folding what was read before', async ({ browser }, info) => {
  desktopOnly(info);
  const tag = runTag();
  const subject = `Thread check ${tag}`;
  const ana = await personPage(browser, 'ana');
  const mail = await Jmap.open(ana);
  const inbox = (await mail.folder('inbox')) ?? '';
  const ben = { name: 'Ben Thread', email: address('ben') };
  const firstId = `first-${tag}@s3.staging.test`;
  const first = await mail.plant(inbox, { from: ben, to: address('ana'), subject, text: 'The first message.', receivedAt: secondsFromNow(-120), read: true, messageId: firstId });
  const second = await mail.plant(inbox, { from: ben, to: address('ana'), subject: `Re: ${subject}`, text: 'The second message.', receivedAt: secondsFromNow(-60), messageId: `second-${tag}@s3.staging.test`, inReplyTo: firstId });
  expect(second.threadId, 'the server puts the reply in the same conversation').toBe(first.threadId);

  await (await rowFor(ana, subject)).click();
  const cards = ana.getByRole('article', { name: L('reader.messageFrom', { name: ben.name }) });
  await expect(cards).toHaveCount(2);
  // Oldest first: the earlier message, already read, folds to a line; the newest is open.
  await expect(cards.first()).toHaveClass(/mail-card-folded/);
  await expect(cards.first()).toContainText('The first message.');
  await expect(cards.last()).not.toHaveClass(/mail-card-folded/);
  // A folded message opens in place.
  await cards.first().getByRole('button', { expanded: false }).click();
  await expect(cards.first()).not.toHaveClass(/mail-card-folded/);
});

test('deleting the open message opens the next one in the list', async ({ browser }, info) => {
  desktopOnly(info);
  const tag = runTag();
  const older = `Next up ${tag}`;
  const newer = `Delete me ${tag}`;
  const ana = await personPage(browser, 'ana');
  const mail = await Jmap.open(ana);
  const inbox = (await mail.folder('inbox')) ?? '';
  const ben = { name: 'Ben', email: address('ben') };
  await mail.plant(inbox, { from: ben, to: address('ana'), subject: older, text: 'Read me next.', receivedAt: secondsFromNow(-2) });
  await mail.plant(inbox, { from: ben, to: address('ana'), subject: newer, text: 'Delete me first.', receivedAt: secondsFromNow(-1) });

  await (await rowFor(ana, newer)).click();
  await expect(ana.getByRole('heading', { name: newer })).toBeVisible();
  await ana.getByRole('toolbar', { name: L('reader.toolbar') }).getByRole('button', { name: L('action.delete'), exact: true }).click();
  // "After deleting, open the next message" is the default: the next one down the list.
  await expect(ana.getByRole('heading', { name: older })).toBeVisible();
  await expect(ana.getByRole('row').filter({ hasText: newer })).toHaveCount(0);
});

test('on a phone, the list opens a message and goes back', async ({ browser }, info) => {
  test.skip(info.project.name !== 'phone', 'phone layout only');
  const subject = `Phone check ${runTag()}`;
  const benPage = await personPage(browser, 'ben');
  await (await Jmap.open(benPage)).send(address('ana'), subject, 'Small screens too.');
  // browser.newContext() takes the project's phone viewport and touch settings.
  const ana = await personPage(browser, 'ana');
  const anaMail = await Jmap.open(ana);
  await anaMail.arrives(subject, (await anaMail.folder('inbox')) ?? undefined);
  const row = ana.getByRole('row').filter({ hasText: subject });
  await expect(async () => {
    if (!(await row.isVisible())) await ana.reload();
    await expect(row).toBeVisible({ timeout: 5000 });
  }).toPass({ timeout: 60_000 });
  await row.click();
  await expect(ana.getByRole('heading', { name: subject })).toBeVisible();
  await ana.goBack();
  await expect(row).toBeVisible();
});
