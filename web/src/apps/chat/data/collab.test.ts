import { describe, expect, it, vi } from 'vitest';
import { registerActions } from '@actions';
import type { ActionContext } from '@contracts/actions';
import { conv } from '../test-fixtures';
import { collabHref, linkTargets, mentionTokens, quickList, quickMeet, quickPoll, refOf, refTokenOf, triggerFromToken } from './collab';
import { conversations } from './store';

const http = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@engine', async (original) => ({ ...(await original<Record<string, unknown>>()), getEngine: () => ({ http }) }));
const shell = vi.hoisted((): { flags: Record<string, boolean> } => ({ flags: {} }));
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useMe: () => ({ user: { username: 'ana' }, flags: shell.flags, plugins: {} }),
}));

describe('collab tokens', () => {
  it('reads the three sigils and the optional prefix', () => {
    expect(triggerFromToken('#groceries-dec')).toMatchObject({ sigil: '#', kind: 'list', query: 'groceries-dec', explicit: false });
    expect(triggerFromToken('$$poll:Lunch')).toMatchObject({ sigil: '$$', kind: 'poll', query: 'lunch', explicit: true });
    expect(triggerFromToken('//standup')).toMatchObject({ sigil: '//', kind: 'meet', query: 'standup' });
    expect(triggerFromToken('#')).toMatchObject({ kind: 'list', query: '' });
  });

  it('ignores issue numbers, other words and odd characters', () => {
    expect(triggerFromToken('#123')).toBeNull();
    expect(triggerFromToken('hello')).toBeNull();
    expect(triggerFromToken('#a_b')).toBeNull();
    expect(triggerFromToken('https://x')).toBeNull();
  });

  it('keeps only the old explicit forms for the collab hook', () => {
    const found = mentionTokens('see #groceries-dec, $$lunch and //meet:standup. #42 #todo #list:trip');
    expect(found.map((f) => f.token)).toEqual(['//meet:standup', '#list:trip']);
  });

  it('links $$lists, %%polls and //meetings when sending, and the old explicit forms, never tags or code', () => {
    const body = 'see #groceries-dec, $$groceries, %%lunch and //standup. `$$secret` <code>%%hidden</code> $$poll:old https://x.test/$$no #list:trip $$groceries';
    expect(linkTargets(body)).toEqual([
      { kind: 'list', slug: 'groceries' },
      { kind: 'poll', slug: 'lunch' },
      { kind: 'meet', slug: 'standup' },
      { kind: 'poll', slug: 'old' },
      { kind: 'list', slug: 'trip' },
    ]);
    // What the writer said No to stays text.
    expect(linkTargets('$$groceries %%lunch', new Set(['list:groceries']))).toEqual([{ kind: 'poll', slug: 'lunch' }]);
  });

  it('turns a linked item into its new sign, and keeps the old one from an older server', () => {
    expect(refTokenOf({ kind: 'list', slug: 'Groceries', token: '#groceries' })).toBe('$$groceries');
    expect(refTokenOf({ kind: 'poll', slug: 'lunch', token: '$$lunch', ref_token: '%%lunch' })).toBe('%%lunch');
    expect(refTokenOf({ kind: 'meet', token: '//meet:standup' })).toBe('//meet:standup');
    expect(refOf({ kind: 'meet', slug: 'standup' })).toEqual({ kind: 'meet', name: 'standup' });
    expect(refOf({ kind: 'meet', token: '//meet:standup' })).toBeNull();
  });

  it('starts a private list from the composer and links it so the chat gets the card', async () => {
    http.post.mockResolvedValueOnce({ id: 'l1' }).mockResolvedValueOnce({ ref: { token: '#groceries' } });
    await quickList('c 1', ' Groceries ');
    expect(http.post.mock.calls).toEqual([
      ['/api/lists', { title: 'Groceries', visibility: 'private' }],
      ['/api/chat/conversations/c%201/refs', { kind: 'list', id: 'l1' }],
    ]);
  });

  it('starts a private poll from the composer and links it so the chat gets the card', async () => {
    http.post.mockReset();
    http.post.mockResolvedValueOnce({ id: 'p1' }).mockResolvedValueOnce({ ref: { token: '$$lunch' } });
    await quickPoll('c 1', ' Lunch? ', [' Yes ', '', 'No']);
    expect(http.post.mock.calls).toEqual([
      ['/api/polls', { question: 'Lunch?', options: ['Yes', 'No'], visibility: 'private' }],
      ['/api/chat/conversations/c%201/refs', { kind: 'poll', id: 'p1' }],
    ]);
  });

  it('seals a list or poll made in an end-to-end chat once it is linked, not in a plain chat', async () => {
    const sealed: string[] = [];
    const hook = (kind: string) => ({
      id: `${kind}s.seal-now` as const,
      label: 'chat.title' as const,
      when: () => false,
      run: (ctx: ActionContext) => {
        sealed.push(`${ctx.selection[0]?.kind}:${ctx.selection[0]?.id}:${http.post.mock.calls.length}`);
        return Promise.resolve();
      },
    });
    const off = registerActions([hook('list'), hook('poll')]);
    shell.flags = { e2ee: true };
    conversations.value = [conv('e1', { e2ee: 'e2e' }), conv('p1', {})];
    try {
      http.post.mockReset();
      http.post.mockResolvedValueOnce({ id: 'l9' }).mockResolvedValueOnce({ ref: { token: '$$groceries' } });
      await quickList('e1', 'Groceries');
      http.post.mockReset();
      http.post.mockResolvedValueOnce({ id: 'p9' }).mockResolvedValueOnce({ ref: { token: '%%lunch' } });
      await quickPoll('e1', 'Lunch?', ['Yes', 'No']);
      // After the link (2 requests in): the chat's people are on the item when it is sealed.
      expect(sealed).toEqual(['lists.list:l9:2', 'polls.poll:p9:2']);
      http.post.mockReset();
      http.post.mockResolvedValueOnce({ id: 'l10' }).mockResolvedValueOnce({ ref: { token: '$$plain' } });
      await quickList('p1', 'Plain');
      expect(sealed).toHaveLength(2);
    } finally {
      off();
      shell.flags = {};
      conversations.value = [];
    }
  });

  it('posts the card sealed before the link in an end-to-end chat with keys here, and as before without keys or the hook', async () => {
    const { keysState } = await import('../e2ee/state');
    const ran: string[] = [];
    const hook = (id: 'lists.chat-card' | 'polls.chat-card' | 'lists.seal-now' | 'polls.seal-now') => ({
      id,
      label: 'chat.title' as const,
      when: () => false,
      run: (ctx: ActionContext) => {
        const item = ctx.selection[0];
        const chat = ctx.selection[1];
        const named = item?.title ? ` "${item.title}"` : '';
        const where = chat ? ` in ${chat.kind}:${chat.id}` : '';
        ran.push(`${id} ${item?.id}${named}${where} after ${http.post.mock.calls.length}`);
        return Promise.resolve();
      },
    });
    const off = registerActions([hook('lists.chat-card'), hook('polls.chat-card'), hook('lists.seal-now'), hook('polls.seal-now')]);
    shell.flags = { e2ee: true };
    conversations.value = [conv('e1', { e2ee: 'e2e' })];
    keysState.value = 'on';
    try {
      http.post.mockReset();
      http.post.mockResolvedValueOnce({ id: 'l9' }).mockResolvedValueOnce({ ref: { token: '$$groceries' } });
      await quickList('e1', ' Groceries ');
      http.post.mockReset();
      http.post.mockResolvedValueOnce({ id: 'p9' }).mockResolvedValueOnce({ ref: { token: '%%lunch' } });
      await quickPoll('e1', ' Lunch? ', ['Yes', 'No']);
      // The sealed card right after the create (1 request in), before the link; the seal after the link.
      expect(ran).toEqual([
        'lists.chat-card l9 "Groceries" in chat.conversation:e1 after 1',
        'lists.seal-now l9 after 2',
        'polls.chat-card p9 "Lunch?" in chat.conversation:e1 after 1',
        'polls.seal-now p9 after 2',
      ]);
      expect(http.post.mock.calls.at(-1)).toEqual(['/api/chat/conversations/e1/refs', { kind: 'poll', id: 'p9' }]);
      // No keys here: the link posts the card, as before.
      ran.length = 0;
      keysState.value = 'locked';
      http.post.mockReset();
      http.post.mockResolvedValueOnce({ id: 'l10' }).mockResolvedValueOnce({ ref: { token: '$$x' } });
      await quickList('e1', 'X');
      expect(ran).toEqual(['lists.seal-now l10 after 2']);
      expect(http.post.mock.calls.map((call) => String(call[0]))).toEqual(['/api/lists', '/api/chat/conversations/e1/refs']);
    } finally {
      off();
      keysState.value = 'disabled';
      shell.flags = {};
      conversations.value = [];
    }
    // Without the hook (an older Lists): the create and the link as before.
    shell.flags = { e2ee: true };
    conversations.value = [conv('e1', { e2ee: 'e2e' })];
    keysState.value = 'on';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      http.post.mockReset();
      http.post.mockResolvedValueOnce({ id: 'l11' }).mockResolvedValueOnce({ ref: { token: '$$y' } });
      await quickList('e1', 'Y');
      expect(http.post.mock.calls.map((call) => String(call[0]))).toEqual(['/api/lists', '/api/chat/conversations/e1/refs']);
    } finally {
      warn.mockRestore();
      keysState.value = 'disabled';
      shell.flags = {};
      conversations.value = [];
    }
  });

  it('starts a meeting from the composer, links it to the chat and gives back its token', async () => {
    http.post.mockReset();
    http.post.mockResolvedValueOnce({ id: 'm1', slug: 'standup-a1b2' }).mockResolvedValueOnce({ ref: { token: '//standup-a1b2' } });
    expect(await quickMeet('c 1', ' Standup ')).toBe('//standup-a1b2');
    expect(http.post.mock.calls).toEqual([
      ['/api/meet', { title: 'Standup' }],
      ['/api/chat/conversations/c%201/refs', { kind: 'meet', id: 'm1' }],
    ]);
  });

  it('points each kind at its own section', () => {
    expect(collabHref('poll', 'p1')).toBe('/polls#p1');
    expect(collabHref('list', 'l 1')).toBe('/lists?id=l%201');
    expect(collabHref('meet', 'm1', 'standup-dec10')).toBe('/meet/standup-dec10');
    expect(collabHref('meet', 'm1')).toBe('/meet?id=m1');
  });
});
