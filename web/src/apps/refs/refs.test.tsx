// The References section: the /r/<word>/<name> page in each state, and the
// always-on part that follows live topic 'refs'.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import type { ChatFrame } from '@lib/legacy/chat/socket';
import { RefHost } from '@kit/ref/host';
import { fakeItem, setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { viewerState } from '@kit/ref/state';
import { peekRefEntry, resolveNow } from '@lib/refs/resolve';
import RefsAlwaysOn, { isRefsFrame } from './AlwaysOn';
import manifest from './manifest';
import RefScreen, { tokenFromRoute } from './RefScreen';
import source from './source';

const engine = vi.hoisted(() => ({ watch: vi.fn(() => ({ close: () => undefined })) }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));

const socket = vi.hoisted(() => {
  const listeners = new Set<(frame: ChatFrame) => void>();
  return {
    listeners,
    push(frame: ChatFrame) {
      for (const listener of listeners) listener(frame);
    },
  };
});
vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    send: () => true,
    isOpen: () => true,
    whenOpen: () => Promise.resolve(true),
    wake: () => undefined,
    subscribe(listener: (frame: ChatFrame) => void) {
      socket.listeners.add(listener);
      return () => socket.listeners.delete(listener);
    },
  }),
}));

let refs: FakeRefs | null = null;

afterEach(() => {
  refs?.cleanup();
  refs = null;
  socket.listeners.clear();
});

function page(word: string, name: string) {
  return render(
    <>
      <RefScreen params={{ word, name }} query={{}} />
      <RefHost />
    </>,
  );
}

describe('refs manifest', () => {
  it('has the /r/ route, no nav entry, and follows topic refs', async () => {
    expect(manifest.routes.map((route) => route.path)).toEqual(['/r/:word/:name+']);
    expect(manifest.nav).toBeUndefined();
    expect(manifest.liveTopics).toEqual(['refs']);
    expect(source.topics?.({} as never)).toEqual(['refs']);
    const { default: Screen } = await manifest.routes[0]!.load();
    expect(Screen).toBe(RefScreen);
  });
});

describe('tokenFromRoute', () => {
  it('reads words and names, a line in two parts', () => {
    expect(tokenFromRoute('list', 'groceries-ab12')).toEqual({ kind: 'list', name: 'groceries-ab12' });
    expect(tokenFromRoute('line', 'groceries/milk-ab12')).toEqual({ kind: 'line', name: 'groceries/milk-ab12' });
    expect(tokenFromRoute('contact', 'mum-ab12')).toEqual({ kind: 'contact', name: 'mum-ab12' });
    expect(tokenFromRoute('person', 'Dee')).toEqual({ kind: 'person', name: 'Dee' });
  });

  it('refuses anything else', () => {
    expect(tokenFromRoute('nope', 'x')).toBeNull();
    expect(tokenFromRoute('list', 'Groceries')).toBeNull();
    expect(tokenFromRoute('list', 'a b')).toBeNull();
    expect(tokenFromRoute('line', 'just-one')).toBeNull();
    expect(tokenFromRoute('list', '')).toBeNull();
    expect(tokenFromRoute(undefined, undefined)).toBeNull();
  });
});

describe('the /r/ page', () => {
  it('shows an item you can open, large, with Go to its section', async () => {
    refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries')] });
    page('list', 'groceries');
    expect(await screen.findByTestId('fake-view')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Groceries' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Go to Lists/ }).getAttribute('href')).toBe('/lists?id=groceries');
    await waitFor(() => expect(document.title).toBe('Groceries · Aird'));
  });

  it('says who can open it and asks for access only when asked', async () => {
    refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries', { state: 'hidden', canOpen: false, owner: 'Ravi' })] });
    page('list', 'groceries');
    expect(await screen.findByText('Only Ravi can open this.')).toBeTruthy();
    expect(screen.queryByTestId('fake-view')).toBeNull();
    expect(refs.calls.some((call) => call.url === '/api/refs/access')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Ask for access' }));
    await waitFor(() => expect(refs!.calls.some((call) => call.url === '/api/refs/access')).toBe(true));
    const asked = await screen.findByRole('button', { name: 'Asked' });
    expect(asked.hasAttribute('disabled')).toBe(true);
  });

  it('an unknown name looks the same as one you may not open', async () => {
    refs = setupFakeRefs({ items: [] });
    page('list', 'no-such-list');
    expect(await screen.findByText('Only its owner can open this.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Reference' })).toBeTruthy();
  });

  it('says a deleted item is deleted', async () => {
    refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries', { state: 'gone', canOpen: false })] });
    page('list', 'groceries');
    expect(await screen.findByRole('heading', { level: 1, name: 'Deleted list' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask for access' })).toBeNull();
  });

  it('says when the section is off for you', async () => {
    refs = setupFakeRefs({ items: [fakeItem('trip', '', { kind: 'poll', state: 'hidden', canOpen: false, off: 'polls' })] });
    page('poll', 'trip');
    expect(await screen.findByText('Polls is turned off for you')).toBeTruthy();
  });

  it('an address with no such kind says so', () => {
    refs = setupFakeRefs();
    page('nothing', 'x');
    expect(screen.getByText("There's no reference at this address.")).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Aird' }).getAttribute('href')).toBe('/');
  });

  it('offline with nothing known, offers to try again', async () => {
    refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries')] });
    refs.offline(true);
    page('list', 'groceries');
    expect(await screen.findByText(/offline/i)).toBeTruthy();
    expect(viewerState.value).toBeNull();
  });
});

describe('following topic refs', () => {
  it('asks the engine to follow the topic and refreshes chips on a frame', async () => {
    refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries')] });
    render(<RefsAlwaysOn />);
    expect(engine.watch).toHaveBeenCalledWith({ source: 'refs', account: 'me', type: 'Ref' }, []);
    await resolveNow([{ kind: 'list', name: 'groceries' }]);
    expect(peekRefEntry({ kind: 'list', name: 'groceries' }).at).toBeGreaterThan(0);
    act(() => socket.push({ type: 'live_state', topic: 'refs', accountId: 'me', changed: { Ref: 'a1' } }));
    expect(peekRefEntry({ kind: 'list', name: 'groceries' }).at).toBe(0);
  });

  it('ignores other topics, and refreshes after a reconnect', async () => {
    refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries')] });
    render(<RefsAlwaysOn />);
    await resolveNow([{ kind: 'list', name: 'groceries' }]);
    act(() => socket.push({ type: 'live_state', topic: 'lists', changed: { List: 'x' } }));
    expect(peekRefEntry({ kind: 'list', name: 'groceries' }).at).toBeGreaterThan(0);
    act(() => socket.push({ type: 'chat_ws_open' }));
    expect(peekRefEntry({ kind: 'list', name: 'groceries' }).at).toBeGreaterThan(0);
    act(() => {
      socket.push({ type: 'chat_ws_close' });
      socket.push({ type: 'chat_ws_open' });
    });
    expect(peekRefEntry({ kind: 'list', name: 'groceries' }).at).toBe(0);
  });

  it('isRefsFrame', () => {
    expect(isRefsFrame({ type: 'live_state', topic: 'refs' })).toBe(true);
    expect(isRefsFrame({ type: 'live_state', topic: 'lists' })).toBe(false);
    expect(isRefsFrame({ type: 'message', topic: 'refs' })).toBe(false);
  });
});
