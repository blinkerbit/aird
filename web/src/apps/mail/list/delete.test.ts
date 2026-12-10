// Deleting from the list: several at once asks first; one goes straight to Trash,
// noting where it came from so Restore can put it back.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import { t } from '@shell';
import { MAIL_ACTIONS } from '../actions';
import type { MailboxSet } from '../data/mailboxes';
import { listSelection, mailboxSets, mailView } from '../state/context';
import { readRoute } from '../state/route';

const fake = vi.hoisted(() => ({ answer: false }));

vi.mock('@kit/dialog', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  confirmDialog: vi.fn(() => Promise.resolve(fake.answer)),
}));

// Nothing is loaded: the messages are plain mail in the Inbox, not drafts.
vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({ record: () => ({ value: undefined, peek: () => undefined }) }),
}));

vi.mock('../data/mutate', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  moveTo: vi.fn(() => Promise.resolve({ handles: [], count: 1, undo: () => Promise.resolve(), done: Promise.resolve([]) })),
}));

const { confirmDialog } = await import('@kit/dialog');
const { moveTo } = await import('../data/mutate');

const trash = { id: 'trash', role: 'trash', name: 'Trash' };
const inbox = { id: 'inbox', role: 'inbox', name: 'Inbox' };

function show(ids: readonly string[]): ActionContext {
  const set = { account: 'a1', list: [inbox, trash], byId: new Map([inbox, trash].map((box) => [box.id, box])), byRole: new Map([inbox, trash].map((box) => [box.role, box])) };
  mailboxSets.value = new Map([['a1', set as unknown as MailboxSet]]);
  mailView.value = { route: readRoute({}), account: 'a1', folder: 'inbox', conversations: false, listed: ids.map((id) => `a1\n${id}`), open: null, role: 'inbox', searching: false };
  return { section: 'mail', path: '/mail', selection: ids.map((id) => ({ kind: 'mail.email', id, accountId: 'a1' })) } as unknown as ActionContext;
}

const remove = (ctx: ActionContext) => MAIL_ACTIONS.find((action) => action.id === 'mail.delete')?.run(ctx);

afterEach(() => {
  vi.mocked(confirmDialog).mockClear();
  vi.mocked(moveTo).mockClear();
  mailboxSets.value = new Map();
  mailView.value = null;
  listSelection.value = null;
});

describe('deleting', () => {
  it('asks before moving several to Trash, and does nothing when told no', async () => {
    fake.answer = false;
    await remove(show(['e1', 'e2', 'e3']));
    expect(confirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: t('mail.confirm.deleteTitle'), danger: true }));
    expect(moveTo).not.toHaveBeenCalled();
    fake.answer = true;
    await remove(show(['e1', 'e2', 'e3']));
    expect(moveTo).toHaveBeenCalledWith(expect.objectContaining({ account: 'a1', ids: ['e1', 'e2', 'e3'] }), 'trash', expect.any(String), expect.anything(), expect.objectContaining({ remember: true }));
  });

  it('moves one message to Trash without asking, remembering where it was', async () => {
    await remove(show(['e1']));
    expect(confirmDialog).not.toHaveBeenCalled();
    expect(moveTo).toHaveBeenCalledWith(expect.objectContaining({ ids: ['e1'] }), 'trash', expect.any(String), expect.anything(), expect.objectContaining({ remember: true }));
  });
});
