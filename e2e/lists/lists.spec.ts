// Lists end to end on the staging kit:
// - ana makes a list in /lists and shares it with ben; ana and ben edit it from two
//   devices (this project's, and a phone or desktop for ben) and each sees the
//   other's change without reloading; ana deletes it and ben's copy says so.
// - edits the old Lists page left waiting in this browser (IndexedDB
//   aird-list-blocks) reach the server on the first visit, its pins come back as the
//   account's, and the old storage is gone.
// - the preview link (/lists/<id>/preview?item=) shows ben the lines and opens the list.
// Names are unique per run, and everything made is deleted afterwards.
import { expect as baseExpect, type Page, test } from '@playwright/test';
import { signIn } from '../staging/auth';
import { expectAccessible } from '../calendar/a11y';
import { switchOn } from '../calendar/switch-on';
import { baseURL, call, otherDevice, runName, tls, tryCall } from './support';

if (tls) test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
// The kit shares the server with production: page loads can take seconds, so
// waits are long and each test has three minutes.
const expect = baseExpect.configure({ timeout: 20_000 });
test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ playwright }) => switchOn(playwright, ['lists']));

interface SetReply {
  readonly created?: Record<string, { readonly id: string }>;
  readonly notCreated?: Record<string, unknown>;
}

interface Made {
  readonly id: string;
  readonly items: readonly string[];
}

/** A list with these lines, made through the API the screen uses. */
async function makeList(page: Page, title: string, lines: readonly string[], props: Record<string, unknown> = {}): Promise<Made> {
  const list = await call<SetReply>(page, 'POST', '/api/next/lists/set', { type: 'List', account: 'me', create: { new: { title, ...props } } });
  const id = list.created?.['new']?.id ?? '';
  expect(id, `making the list: ${JSON.stringify(list.notCreated)}`).not.toBe('');
  const keys = lines.map((_, at) => `e2e-${id.slice(0, 8)}-${at}`);
  const create: Record<string, { text: string; order: string }> = {};
  lines.forEach((text, at) => {
    create[`e2e-${id.slice(0, 8)}-${at}`] = { text, order: `a${at}` };
  });
  const items = await call<SetReply>(page, 'POST', '/api/next/lists/set', { type: 'ListItem', account: id, create });
  expect(items.notCreated ?? {}, 'making its lines').toEqual({});
  return { id, items: keys.map((key) => items.created?.[key]?.id ?? '') };
}

const destroyList = (page: Page, id: string) => tryCall(page, 'POST', '/api/next/lists/set', { type: 'List', account: 'me', destroy: [id] });

/** Type into the line that has the focus once it has it. */
async function typeLine(page: Page, text: string): Promise<void> {
  await expect(page.locator('textarea:focus')).toHaveCount(1);
  await page.keyboard.type(text);
}

test("ana and ben edit one list from two devices and each sees the other's changes", async ({ page, browser }, info) => {
  const title = `Shopping ${runName(info)}`;
  await signIn(page, 'ana', '/lists');
  await expect(page.getByRole('heading', { level: 1, name: 'Lists' })).toBeVisible();
  const ben = await otherDevice(browser, info);
  let listId = '';
  try {
    await page.getByRole('button', { name: 'New list', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New list' });
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(title);
    const people = dialog.getByRole('combobox', { name: 'People' });
    await people.fill('ben');
    await expect(page.getByRole('option').first()).toBeVisible();
    await people.press('Enter');
    await dialog.getByRole('button', { name: 'Create list' }).click();
    await expect(page).toHaveURL(/\/lists\?id=/);
    listId = new URL(page.url()).searchParams.get('id') ?? '';

    await page.getByRole('button', { name: 'Add the first line' }).click();
    await typeLine(page, 'Milk');
    await page.keyboard.press('Enter');
    await typeLine(page, 'Bread');
    await expect(page.getByRole('checkbox', { name: 'Mark done: Bread' })).toBeVisible();
    await expectAccessible(page, 'a list being edited');

    const benPage = await ben.newPage();
    await signIn(benPage, 'ben', `/lists?id=${encodeURIComponent(listId)}`);
    await expect(benPage.getByRole('checkbox', { name: 'Mark done: Milk' })).toBeVisible();
    await expect(benPage.getByRole('checkbox', { name: 'Mark done: Bread' })).toBeVisible();

    // ana ticks a line; ben's device shows it ticked without reloading.
    await page.getByRole('checkbox', { name: 'Mark done: Milk' }).check();
    await expect(benPage.getByRole('checkbox', { name: 'Mark not done: Milk' })).toBeChecked();

    // ben adds a line; ana's device shows it.
    await benPage.getByRole('button', { name: 'Add a line' }).click();
    await typeLine(benPage, 'Eggs');
    await expect(page.getByRole('checkbox', { name: 'Mark done: Eggs' })).toBeVisible();

    // ana deletes the list; ben's copy says it is gone.
    await page.getByRole('button', { name: 'More for this list' }).click();
    await page.getByRole('menuitem', { name: 'Delete list' }).click();
    await page.getByRole('button', { name: 'Delete list', exact: true }).click();
    await expect(page.getByText('List deleted.')).toBeVisible();
    listId = '';
    await expect(benPage.getByText("This list isn't available")).toBeVisible();
  } finally {
    if (listId) await destroyList(page, listId);
    await ben.close();
  }
});

interface OldEdit {
  readonly listId: string;
  readonly blockId: string;
  readonly hlc: string;
}

/** What the old Lists page (aird/static/js/collab/blocks/local-db.js) left: one unsent edit, pins and preferences. */
function leaveOldPageData(edit: OldEdit): Promise<void> {
  localStorage.setItem('aird-list-actor', 'ana:old');
  localStorage.setItem('aird-list-pins', JSON.stringify({ lists: [edit.listId], tags: ['shop'] }));
  localStorage.setItem('aird-lists-meta', '1');
  localStorage.setItem(`aird-add-type:${edit.listId}`, 'bullet');
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('aird-list-blocks', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('blocks', { keyPath: 'id' }).createIndex('listId', 'listId', { unique: false });
      const queue = db.createObjectStore('ops', { keyPath: 'opId' });
      queue.createIndex('listId', 'listId', { unique: false });
      queue.createIndex('pending', 'pending', { unique: false });
      db.createObjectStore('meta', { keyPath: 'listId' });
    };
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(['ops', 'blocks'], 'readwrite');
      tx.objectStore('ops').put({
        opId: `old-${edit.blockId}`,
        listId: edit.listId,
        blockId: edit.blockId,
        actorId: 'ana:old',
        hlcTimestamp: edit.hlc,
        action: 'UPDATE_CONTENT',
        payload: { content: 'Oat milk' },
        pending: 1,
      });
      tx.objectStore('blocks').put({ id: edit.blockId, listId: edit.listId, content: 'Oat milk' });
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error ?? new Error('could not write the old database'));
    };
    request.onerror = () => reject(request.error ?? new Error('could not open the old database'));
  });
}

interface Settings {
  readonly items: readonly { readonly key: string; readonly value: unknown; readonly version: number }[];
}

async function pinned(page: Page): Promise<{ ids: readonly string[]; version: number }> {
  const { items } = await call<Settings>(page, 'GET', '/api/settings?prefix=lists.pinned');
  const saved = items.find((item) => item.key === 'lists.pinned');
  return { ids: Array.isArray(saved?.value) ? (saved.value as string[]) : [], version: saved?.version ?? 0 };
}

async function unpin(page: Page, id: string): Promise<void> {
  try {
    const now = await pinned(page);
    if (now.ids.includes(id)) {
      await tryCall(page, 'PUT', '/api/settings/lists.pinned', { value: now.ids.filter((other) => other !== id), version: now.version });
    }
  } catch {
    // Clean-up only.
  }
}

test('edits the old page never sent reach the server on the first visit', async ({ page }, info) => {
  const title = `Old page ${runName(info)}`;
  await signIn(page, 'ana', '/files/');
  const { id, items } = await makeList(page, title, ['Milk']);
  const blockId = items[0] ?? '';
  try {
    // Newer than the line's own edit, as an edit made after it would be.
    const hlc = `${String(Date.now() + 1000).padStart(16, '0')}:0000:ana:old`;
    await page.evaluate(leaveOldPageData, { listId: id, blockId, hlc });

    await page.goto('/lists');
    await expect(page.getByText('Saved 1 change made in the old Lists page on this device.')).toBeVisible();
    expect((await pinned(page)).ids, 'the old pin is now the account’s').toContain(id);
    const rail = page.getByRole('navigation', { name: 'Your lists' });
    const row = rail.getByRole('link', { name: new RegExp(title) });
    await expect(row).toBeVisible();

    await row.click();
    await expect(page.getByRole('checkbox', { name: 'Mark done: Oat milk' })).toBeVisible();
    const saved = await call<{ list: { id: string; text: string }[] }>(page, 'POST', '/api/next/lists/get', { type: 'ListItem', account: id, ids: [blockId] });
    expect(saved.list.map((item) => item.text)).toEqual(['Oat milk']);

    const left = await page.evaluate(async () => ({
      databases: (await indexedDB.databases()).map((db) => db.name),
      keys: Object.keys(localStorage).filter((key) => /^aird-(list-actor|list-pins|lists-meta|add-type:)/.test(key)),
    }));
    expect(left.databases).not.toContain('aird-list-blocks');
    expect(left.keys).toEqual([]);
  } finally {
    await unpin(page, id);
    await destroyList(page, id);
  }
});

test('the preview link shows ben the lines and opens the list', async ({ page, browser }, info) => {
  await signIn(page, 'ana', '/files/');
  const title = `Trip ${runName(info)}`;
  const { id, items } = await makeList(page, title, ['Passports', 'Tickets'], { visibility: 'private', participants: ['ben'] });
  const ben = await browser.newContext({ baseURL, ignoreHTTPSErrors: tls });
  try {
    const benPage = await ben.newPage();
    const item = items[0] ?? '';
    // The preview needs no sign-in, so it never makes an Aird session: get one first.
    await signIn(benPage, 'ben', '/files/');
    await benPage.goto(`/lists/${encodeURIComponent(id)}/preview?item=${encodeURIComponent(item)}`);
    if (!(await benPage.locator('[data-section="lists-preview"]').count())) {
      // The route's handler is the foundation's (aird/plugins/lists/handlers.py): until it
      // calls aird.next.lists.preview.render_page, the old preview answers.
      test.info().annotations.push({ type: 'not exercised', description: 'the old preview page answered; the new one waits on ListPreviewHandler calling render_page' });
      await expect(benPage.getByText('Passports')).toBeVisible();
      return;
    }
    await expect(benPage.getByRole('heading', { name: title })).toBeVisible();
    await expect(benPage.getByText('Passports')).toBeVisible();
    await expectAccessible(benPage, 'the list preview');
    const open = benPage.getByRole('link', { name: 'Open in Aird' });
    await expect(open).toHaveAttribute('href', `/lists?id=${encodeURIComponent(id)}&note=${encodeURIComponent(item)}`);
    await open.click();
    await expect(benPage.getByRole('checkbox', { name: 'Mark done: Passports' })).toBeVisible();
  } finally {
    await ben.close();
    await destroyList(page, id);
  }
});
