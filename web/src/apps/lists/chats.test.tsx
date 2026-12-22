// A list shared in chats, on the Lists screen: the meta line names the chats;
// the settings show one row per chat (the switch for a group, × to take its
// access away, a chat you're not in only counted), the people invited one by
// one apart, and saving sends only those people.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { toasts } from '@kit/toast';
import { FakeLists, listRecord, nav, renderScreen, seedLists, warmUp } from './fixtures';
import source from './source';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

const family = { conversationId: 'c1', title: 'Family', kind: 'group', members: 5, follow: false, people: ['asha', 'ben'], canChange: true, mine: true };
const direct = { conversationId: 'c2', title: 'Cy', kind: 'dm', members: 2, follow: false, people: ['cy'], canChange: true, mine: true };
const elsewhere = { conversationId: 'c3', title: '', kind: 'group', members: 0, follow: false, people: ['dee'], canChange: false, mine: false };

let lists: FakeLists;
/** Calls to chat's endpoints: [method path, body]. */
let calls: [string, unknown][];
/** The next calls to chat's endpoints fail (403) while this is above 0. */
let failing: number;

function refuse(): Response {
  return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
}

async function show() {
  const server = new FakeJmap();
  lists = new FakeLists();
  seedLists(lists);
  lists.put('List', 'me', [
    listRecord('L1', 'Groceries', { groupId: 'G1', participants: ['asha', 'ben', 'cy', 'dee', 'lsvk'], chats: [family, direct, elsewhere], itemCount: 3 }),
  ]);
  lists.serve(server);
  const chat = (method: string, path: string, answer: (body: unknown) => unknown) =>
    server.route(method, path, ({ body }) => {
      calls.push([`${method} ${path}`, body]);
      if (failing > 0) {
        failing -= 1;
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap answers with a thrown Response as is
        throw refuse();
      }
      return answer(body);
    });
  chat('PATCH', '/api/chat/conversations/c1/refs/list/L1/access', (body) => ({
    kind: 'list',
    id: 'L1',
    access: (body as { follow?: boolean }).follow ? 'chat-live' : 'chat',
    follow: (body as { follow?: boolean }).follow === true,
    group: true,
    canChange: true,
    members: 5,
  }));
  chat('DELETE', '/api/chat/conversations/c2/refs', () => ({ ok: true }));
  startTestEngine({ server, sources: [source] });
  await renderScreen({ id: 'L1' });
}

async function settings(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
  return screen.findByRole('dialog', { name: 'List settings' });
}

const row = (dialog: HTMLElement, text: string) => within(dialog).getByText(text).closest('li') as HTMLElement;

describe('a list shared in chats', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    nav.to = null;
    nav.urls = [];
    toasts.value = [];
    calls = [];
    failing = 0;
  });
  afterEach(async () => {
    cleanup();
    stopEngine();
    (await import('./data/store')).resetEdits();
  });

  it('names its chats and the people invited one by one under the title', async () => {
    await show();
    expect(await screen.findByText("Family group chat · Chat with Cy · A chat you're not in · lsvk")).toBeTruthy();
  });

  it('shows one row per chat, and the people invited one by one apart', async () => {
    await show();
    const dialog = await settings();
    const group = row(dialog, 'Family');
    expect(within(group).getByText('Group chat · 5 people')).toBeTruthy();
    expect(within(group).getByRole('switch', { name: /Include people who join later/ })).toBeTruthy();
    expect(within(group).getByRole('button', { name: 'Stop sharing with Family' })).toBeTruthy();
    const dm = row(dialog, 'Cy');
    expect(within(dm).getByText('Direct chat')).toBeTruthy();
    expect(within(dm).queryByRole('switch')).toBeNull();
    expect(within(dm).getByRole('button', { name: 'Stop sharing with Cy' })).toBeTruthy();
    const other = row(dialog, "A chat you're not in · 1 person");
    expect(within(other).queryByRole('button')).toBeNull();
    expect(within(other).queryByRole('switch')).toBeNull();
    // Only lsvk was invited on their own.
    expect(within(dialog).getByText('People invited one by one')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Remove lsvk' })).toBeTruthy();
    for (const name of ['asha', 'ben', 'cy', 'dee']) expect(within(dialog).queryByRole('button', { name: `Remove ${name}` })).toBeNull();
  });

  it('turns "Include people who join later" on at once, and back when refused', async () => {
    await show();
    const dialog = await settings();
    const toggle = within(row(dialog, 'Family')).getByRole<HTMLInputElement>('switch', { name: /Include people who join later/ });
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    await waitFor(() => expect(calls).toEqual([['PATCH /api/chat/conversations/c1/refs/list/L1/access', { follow: true }]]));
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);

    failing = 1;
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(await screen.findByText("Couldn't change who can open it. Try again.")).toBeTruthy();
    expect(calls.at(-1)).toEqual(['PATCH /api/chat/conversations/c1/refs/list/L1/access', { follow: false }]);
    expect(toggle.checked).toBe(true);
  });

  it('takes a chat’s access away with its ×, after asking', async () => {
    await show();
    const dialog = await settings();
    fireEvent.click(within(row(dialog, 'Cy')).getByRole('button', { name: 'Stop sharing with Cy' }));
    const ask = await screen.findByRole('heading', { name: 'Stop sharing with Cy?' });
    fireEvent.click(within(ask.closest('dialog') as HTMLElement).getByRole('button', { name: 'Stop sharing' }));
    await waitFor(() => expect(calls).toEqual([['DELETE /api/chat/conversations/c2/refs', { refs: [{ kind: 'list', id: 'L1' }] }]]));
    expect(await screen.findByText('Cy no longer has this list.')).toBeTruthy();
    await waitFor(() => expect(within(dialog).queryByText('Direct chat')).toBeNull());
    expect(within(dialog).getByText('Family')).toBeTruthy();
  });

  it('saves only the people invited one by one', async () => {
    await show();
    const dialog = await settings();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(lists.sets.filter((call) => call.type === 'List')).toHaveLength(1));
    const [saved] = lists.sets.filter((call) => call.type === 'List');
    expect(saved?.update?.['L1']?.['participants']).toEqual(['lsvk']);
    expect(saved?.update?.['L1']).not.toHaveProperty('chats');
  });
});
