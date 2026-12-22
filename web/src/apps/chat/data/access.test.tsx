// What the people of a chat may open of what a message refers to: links at
// send, shares on "Yes", nothing for "No", questions again after a forward,
// and pinning to the shelf.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefAccessAnswer, RefOption, RefToken } from '@contracts/refs';
import { DialogHost } from '@kit/dialog';
import { fakeItem, fakeListKind, setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { afterForward, beforeSend, pinToShelf } from './access';
import { chatApi } from './api';
import { pinsOf, setPins } from './refs';

const http = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@engine', async (original) => ({ ...(await original<Record<string, unknown>>()), getEngine: () => ({ http }) }));
vi.mock('./api', () => ({ chatApi: { addPin: vi.fn(), refs: vi.fn() } }));
vi.mock('./store', () => ({
  conversation: (id: string) => ({
    id,
    title: 'Family',
    kind: 'group',
    members: [
      { username: 'ana', accepted: 1 },
      { username: 'ben', accepted: 1 },
      { username: 'cleo', accepted: 0 },
    ],
  }),
  onLocalSettled: () => undefined,
}));

const fileKind = fakeListKind([], {
  kind: 'file',
  icon: 'file',
  label: 'core.refs.kind.file',
  snapshot: (option: RefOption) => Promise.resolve({ title: option.title, text: 'the plan' }),
});

function answer(question: 'access' | 'share', token: RefToken, yes: boolean): RefAccessAnswer {
  const option: RefOption = { kind: token.kind, id: token.name, title: token.name, name: token.name };
  return { question, option, token, people: ['ben'], yes };
}

const linked = (): unknown[] => (http.post.mock.calls as [string, unknown][]).filter(([url]) => url.endsWith('/refs')).map(([, body]) => body);

let refs: FakeRefs;

describe('chat access', () => {
  beforeEach(() => {
    http.post.mockReset();
    http.post.mockResolvedValue({ ref: { kind: 'list', id: 'l1', title: 'Groceries' } });
    refs = setupFakeRefs({ kinds: [fakeListKind(), fileKind] });
  });
  afterEach(() => refs.cleanup());

  it('links the lists, polls and meetings a message names, but not one answered No', async () => {
    const body = '$$groceries %%lunch //standup `$$code`';
    await beforeSend('c1', body, new Map([['list:groceries', answer('access', { kind: 'list', name: 'groceries' }, false)]]));
    expect(linked()).toEqual([
      { kind: 'poll', slug: 'lunch' },
      { kind: 'meet', slug: 'standup' },
    ]);
  });

  it("links a line's list only on Yes, and forgets answers for references taken out", async () => {
    const line = { kind: 'line', name: 'groceries/milk-1' } as RefToken;
    await beforeSend(
      'c1',
      'get $$groceries/milk-1',
      new Map([
        ['line:groceries/milk-1', answer('access', line, true)],
        ['poll:gone', answer('access', { kind: 'poll', name: 'gone' }, true)],
      ]),
    );
    expect(linked()).toEqual([{ kind: 'list', slug: 'groceries' }]);
  });

  it('shares your own file with the chat on Yes, and nothing on No', async () => {
    const file = { kind: 'file', name: 'plan-ab12' } as RefToken;
    await beforeSend('c1', 'see ~/plan-ab12', new Map([['file:plan-ab12', answer('share', file, false)]]));
    expect(refs.calls.filter((call) => call.url === '/api/refs/shares')).toEqual([]);
    await beforeSend('c1', 'see ~/plan-ab12', new Map([['file:plan-ab12', answer('share', file, true)]]));
    const shares = refs.calls.filter((call) => call.url === '/api/refs/shares');
    expect(shares).toHaveLength(1);
    expect(shares[0]?.body).toMatchObject({ kind: 'file', name: 'plan-ab12', place: { kind: 'chat.conversation', id: 'c1' }, snapshot: { title: 'plan-ab12', text: 'the plan' } });
  });

  it('asks the forwarder again, per chat, only about what they own', async () => {
    refs.set(fakeItem('mine', 'Mine', { owner: 'ana' }));
    refs.set(fakeItem('theirs', 'Theirs', { owner: 'ben' }));
    render(<DialogHost />);
    await afterForward('look $$mine $$theirs @ben', ['c2'], 'ana');
    // The fake list kind can't share, so no question shows: nothing given.
    expect(screen.queryByRole('heading', { name: 'Give people here access?' })).toBeNull();
    expect(linked()).toEqual([]);
    const resolved = refs.calls.filter((call) => call.url === '/api/refs/resolve');
    expect(resolved).toHaveLength(1);
    expect((resolved[0]?.body as { tokens: RefToken[] }).tokens).toEqual([
      { kind: 'list', name: 'mine' },
      { kind: 'list', name: 'theirs' },
    ]);
  });

  it('pins your own file after asking, and shares it on Yes', async () => {
    vi.mocked(chatApi.addPin).mockResolvedValue({
      pin: { kind: 'file', id: 'plan-ab12', name: 'plan-ab12', ref_token: '~/plan-ab12', title: 'Plan', state: 'ok', canOpen: true, mine: true },
    });
    setPins('c3', []);
    render(<DialogHost />);
    const done = pinToShelf('c3', { kind: 'file', id: 'docs/plan.pdf', title: 'Plan', name: 'plan-ab12', personal: true });
    const dialog = (await screen.findByRole('heading', { name: 'Let people here see it?' })).closest('dialog') as HTMLElement;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Let them see it' }));
    expect(await done).toBe(true);
    expect(chatApi.addPin).toHaveBeenCalledWith('c3', { kind: 'file', name: 'plan-ab12' });
    expect(pinsOf('c3').map((pin) => pin.ref_token)).toEqual(['~/plan-ab12']);
    await waitFor(() => expect(refs.calls.filter((call) => call.url === '/api/refs/shares')).toHaveLength(1));
  });

  it('pins a list by linking it', async () => {
    expect(await pinToShelf('c4', { kind: 'list', id: 'l1', title: 'Groceries', name: 'groceries' })).toBe(true);
    expect(linked()).toEqual([{ kind: 'list', slug: 'groceries' }]);
    http.post.mockRejectedValueOnce(new Error('forbidden'));
    expect(await pinToShelf('c4', { kind: 'list', id: 'l2', title: 'Secret', name: 'secret' })).toBe(false);
  });
});
