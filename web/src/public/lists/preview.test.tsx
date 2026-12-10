// The list preview against a fake server: a list with its lines and the way
// in, a visitor who must sign in first, and a list they can't open.
import { render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttp } from '@engine/guest';
import type { PreviewData } from './Preview';
import { Preview, setHttp } from './Preview';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function serve(reply: (url: URL) => Response): URL[] {
  const asked: URL[] = [];
  const fetch = (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://aird.test');
    asked.push(url);
    return Promise.resolve(reply(url));
  };
  setHttp(createHttp({ xsrf: () => 'test-xsrf', fetch, base: 'http://aird.test' }));
  return asked;
}

const GROCERIES: PreviewData = {
  title: 'Groceries',
  openPath: '/lists?id=L1',
  items: [
    { text: 'Milk', kind: 'checkbox', done: true, depth: 0 },
    { text: 'Bread', kind: 'checkbox', done: false, depth: 0 },
    { text: 'Rye', kind: 'bullet', done: false, depth: 1 },
  ],
  more: 4,
};

describe('list preview', () => {
  afterEach(() => setHttp(null));

  it('shows the lines and opens the list', async () => {
    const asked = serve(() => json(GROCERIES));
    render(<Preview list="L1" item="i2" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Groceries' })).toBeTruthy();
    expect(asked[0]?.pathname).toBe('/api/next/lists/L1/preview');
    expect(asked[0]?.searchParams.get('item')).toBe('i2');
    expect(screen.getByRole('img', { name: 'Done' })).toBeTruthy();
    expect(screen.getByText('Rye')).toBeTruthy();
    expect(screen.getByText('and 4 more lines')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in Aird' }).getAttribute('href')).toBe('/lists?id=L1');
  });

  it('never links off the site', async () => {
    serve(() => json({ ...GROCERIES, openPath: '//evil.example/x' }));
    render(<Preview list="L1" item="i2" />);
    const open = await screen.findByRole('link', { name: 'Open in Aird' });
    expect(open.getAttribute('href')).toBe('/lists?id=L1&note=i2');
  });

  it('asks a signed-out visitor to sign in and come back', async () => {
    serve(() => json({ error: 'auth_required' }, 401));
    render(<Preview list="L1" item="" />);
    const link = await screen.findByRole('link', { name: 'Sign in' });
    expect(link.getAttribute('href')).toBe(`/login?next=${encodeURIComponent(globalThis.location.pathname + globalThis.location.search)}`);
  });

  it("tells someone without access that they can't open it", async () => {
    serve(() => json({ error: 'not_found' }, 404));
    render(<Preview list="L1" item="" />);
    expect(await screen.findByRole('heading', { name: "You can't open this list" })).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
