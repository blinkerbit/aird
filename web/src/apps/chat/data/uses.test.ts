// What a chat message refers to ("Linked from") and whom it mentions, as the
// browser tells the server (bodies are end-to-end encrypted).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSend } from './store';
import type { Message } from './types';
import { forgetReported, mentionList, messageRefs, reportDeleted, reportUses } from './uses';

const setUses = vi.hoisted(() => vi.fn((..._args: unknown[]) => Promise.resolve()));
const settled = vi.hoisted(() => ({ listener: null as null | ((local: LocalSend, message: Message) => void) }));

vi.mock('@lib/refs/api', () => ({ setUses }));
vi.mock('@lib/legacy/chat/e2e', () => ({
  // The old apps' rule: '@username' of a member, anywhere.
  mentionsIn: (text: string, members: readonly string[]) => members.filter((name) => new RegExp(`(^|\\s)@${name}\\b`).test(text)),
}));
vi.mock('./store', () => ({
  conversation: (id: string) => (id === 'c1' ? { id, title: 'Family' } : undefined),
  onLocalSettled: (listener: (local: LocalSend, message: Message) => void) => {
    settled.listener = listener;
  },
}));

describe('chat uses', () => {
  beforeEach(() => {
    forgetReported();
    setUses.mockClear();
  });

  it('reads references once each, never in code', () => {
    expect(messageRefs('see $$groceries and %%lunch, $$groceries again `$$secret` <code>//hidden</code>')).toEqual([
      { kind: 'list', name: 'groceries' },
      { kind: 'poll', name: 'lunch' },
    ]);
    expect(messageRefs('<p>call <strong>@Ben</strong> about ~/plan-ab12</p>')).toEqual([
      { kind: 'person', name: 'Ben' },
      { kind: 'file', name: 'plan-ab12' },
    ]);
  });

  it('sends members as usernames, groups as @@name and @everyone in groups only', () => {
    const members = ['ben', 'Bea'];
    expect(mentionList('hi @ben and @bea, @@family @everyone `@zed`', members, true)).toEqual(['ben', 'Bea', '@@family', '@everyone']);
    expect(mentionList('hi @everyone', members, false)).toEqual([]);
    // Someone who isn't here isn't sent; code never counts.
    expect(mentionList('@carol `@ben` <code>@bea</code>', members, true)).toEqual([]);
    expect(mentionList('', members, true)).toEqual([]);
  });

  it('reports a message with references once, with the chat as place', async () => {
    await reportUses('c1', 'm1', 'see $$groceries');
    await reportUses('c1', 'm1', 'see $$groceries');
    expect(setUses).toHaveBeenCalledTimes(1);
    expect(setUses).toHaveBeenCalledWith({ kind: 'chat.conversation', id: 'c1', message: 'm1', title: 'Family' }, [{ kind: 'list', name: 'groceries' }]);
  });

  it('sends nothing for a new message with no references, but an edit always reports', async () => {
    await reportUses('c1', 'm2', 'just words');
    expect(setUses).not.toHaveBeenCalled();
    await reportUses('c1', 'm2', 'just words, edited', true);
    expect(setUses).toHaveBeenCalledWith({ kind: 'chat.conversation', id: 'c1', message: 'm2', title: 'Family' }, []);
  });

  it('tries again after a failure', async () => {
    setUses.mockRejectedValueOnce(new Error('offline'));
    await reportUses('c9', 'm3', '%%lunch');
    await reportUses('c9', 'm3', '%%lunch');
    expect(setUses).toHaveBeenCalledTimes(2);
    expect(setUses.mock.calls[1]?.[0]).toEqual({ kind: 'chat.conversation', id: 'c9', message: 'm3' });
  });

  it('a deleted message refers to nothing, unless it never did', async () => {
    await reportUses('c1', 'm4', '$$groceries');
    setUses.mockClear();
    await reportDeleted('c1', 'm4');
    expect(setUses).toHaveBeenCalledWith({ kind: 'chat.conversation', id: 'c1', message: 'm4' }, []);
    setUses.mockClear();
    await reportUses('c1', 'm5', 'nothing here', true);
    setUses.mockClear();
    await reportDeleted('c1', 'm5');
    expect(setUses).not.toHaveBeenCalled();
  });

  it('reports a socket send once its echo gives it an id', () => {
    expect(settled.listener).toBeTypeOf('function');
    settled.listener?.({ kind: 'text', body: 'see //standup' } as LocalSend, { id: 'm6', conversation_id: 'c1' } as Message);
    expect(setUses).toHaveBeenCalledWith({ kind: 'chat.conversation', id: 'c1', message: 'm6', title: 'Family' }, [{ kind: 'meet', name: 'standup' }]);
    setUses.mockClear();
    // A GIF's title is not the writer's words.
    settled.listener?.({ kind: 'gif', body: '#happy dance' } as LocalSend, { id: 'm7', conversation_id: 'c1' } as Message);
    expect(setUses).not.toHaveBeenCalled();
  });
});
