// The Search screen against a fake /search/ws: a content search from a
// folder with hits grouped by file and marked, Stop and Escape, file names,
// no matches, refusals and signing out, checks before searching, the address
// running a search and Back showing it again, the admin switch, and the
// command bar's offers.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeSockets } from '@engine/testing';
import { fakeSockets } from '@engine/testing';
import { fileUrl, folderPattern, pieces, queryFrom, urlFor } from './data/query';
import { forgetSearch } from './data/run';
import { flags, nav, renderScreen, warmUp } from './fixtures';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

let sockets: FakeSockets;

const box = () => screen.getByRole('searchbox', { name: /Text to find|File name/ });
const results = () => screen.findByRole('region', { name: 'Results' });
const status = () => screen.getByRole('status');

function search(text: string) {
  fireEvent.input(box(), { target: { value: text } });
  fireEvent.submit(screen.getByRole('search', { name: 'Search' }));
  const socket = sockets.last('/search/ws');
  socket.accept();
  return socket;
}

describe('search screen', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    sockets = fakeSockets();
    nav.to = null;
    nav.urls = [];
    for (const key of Object.keys(flags)) delete flags[key];
  });
  afterEach(() => {
    cleanup();
    forgetSearch();
    sockets.restore();
  });

  it('searches inside the files of a folder and groups the hits by file', async () => {
    await renderScreen('/search?path=Docs/');
    expect(screen.getByRole('heading', { level: 1, name: 'Search' })).toBeTruthy();
    expect(screen.getByText('In Docs')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Which files' }).value).toBe('Docs/**/*');
    const socket = search('tax');
    expect(socket.sent).toEqual([{ pattern: 'Docs/**/*', search_text: 'tax', search_mode: 'content' }]);
    expect(nav.urls).toEqual(['/search?q=tax&path=Docs']);
    socket.push({ type: 'search_start', pattern: 'Docs/**/*', search_text: 'tax', search_mode: 'content' });
    socket.push({ type: 'scanning', file_path: 'Docs/a.txt', files_searched: 1 });
    socket.push({ type: 'match', file_path: 'Docs/a.txt', line_number: 3, line_content: 'tax due: tax', search_text: 'tax' });
    socket.push({ type: 'match', file_path: 'Docs/a.txt', line_number: 9, line_content: 'syntax', search_text: 'tax' });
    socket.push({ type: 'match', file_path: 'Docs/2026/b.md', line_number: 1, line_content: '# tax', search_text: 'tax' });
    expect(await screen.findByText(/Searching… 3 matches · 1 file looked at/)).toBeTruthy();
    socket.push({ type: 'search_complete', matches: 3, files_searched: 7 });
    await waitFor(() => expect(status().textContent).toContain('3 matches in 2 files.'));
    expect(socket.closedWith).toBe(1000);

    const list = await results();
    const name = within(list).getByRole('link', { name: 'a.txt' });
    expect(name.getAttribute('href')).toBe('/files/Docs/a.txt');
    expect(within(list).getByRole('link', { name: 'Docs/2026' }).getAttribute('href')).toBe('/files/Docs/2026/');
    const marks = [...list.querySelectorAll('mark')].map((mark) => mark.textContent);
    expect(marks).toEqual(['tax', 'tax', 'tax', 'tax']);
    expect(within(list).getByLabelText('Line 9')).toBeTruthy();

    fireEvent.click(within(list).getByRole('button', { name: 'Hide all matches' }));
    expect(list.querySelectorAll('mark')).toHaveLength(0);
    fireEvent.click(within(list).getAllByRole('button', { name: 'Show matches' })[0]!);
    expect(list.querySelectorAll('mark')).toHaveLength(3);
  });

  it('stops a search with Stop or Escape and keeps what it found', async () => {
    await renderScreen('/search');
    let socket = search('budget');
    socket.push({ type: 'search_start' });
    socket.push({ type: 'match', file_path: 'plan.txt', line_number: 2, line_content: 'budget 2027' });
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(status().textContent).toContain('Stopped. 1 match so far.'));
    expect(socket.closedWith).toBe(1000);
    expect(within(await results()).getByRole('link', { name: 'plan.txt' })).toBeTruthy();

    socket = search('forecast');
    socket.push({ type: 'search_start' });
    fireEvent.keyDown(box(), { key: 'Escape' });
    await waitFor(() => expect(status().textContent).toContain('Stopped. Nothing found so far.'));
    expect(socket.closedWith).toBe(1000);
  });

  it('finds files by name', async () => {
    await renderScreen('/search');
    fireEvent.click(screen.getByRole('button', { name: 'File names' }));
    const socket = search('rep');
    expect(socket.sent).toEqual([{ pattern: '**/*', search_text: 'rep', search_mode: 'filename' }]);
    expect(nav.urls).toEqual(['/search?q=rep&mode=filename']);
    socket.push({ type: 'match', file_path: 'work/Report #1.pdf', line_number: 0, line_content: 'work/Report #1.pdf' });
    socket.push({ type: 'search_complete', matches: 1, files_searched: 40 });
    const list = await results();
    expect(within(list).getByRole('link', { name: 'Report #1.pdf' }).getAttribute('href')).toBe('/files/work/Report%20%231.pdf');
    expect(list.querySelector('mark')).toBeNull();
  });

  it('says so when the server stopped at its cap', async () => {
    await renderScreen('/search?q=tax');
    const socket = sockets.last('/search/ws');
    socket.accept();
    socket.push({ type: 'match', file_path: 'a.txt', line_number: 1, line_content: 'tax' });
    socket.push({ type: 'search_complete', matches: 1, files_searched: 9, capped: true });
    await waitFor(() => expect(status().textContent).toMatch(/Stopped at 5,?000 matches\./));
    expect(within(await results()).getByRole('link', { name: 'a.txt' })).toBeTruthy();
  });

  it('says when nothing matched, when the server refuses, and when you are signed out', async () => {
    await renderScreen('/search');
    let socket = search('zebra');
    socket.push({ type: 'no_files', message: 'No matches found in 12 files.', files_searched: 12 });
    await waitFor(() => expect(status().textContent).toContain('No matches in 12 files.'));

    socket = search('zebra2');
    socket.push({ type: 'error', message: 'Search parameters too long' });
    await waitFor(() => expect(status().textContent).toContain('The search was refused: Search parameters too long'));
    socket = search('zebra3');
    socket.push({ type: 'error', message: "Search failed: [Errno 13] Permission denied: '/srv/x'" });
    await waitFor(() => expect(status().textContent).toContain('Something went wrong while searching.'));
    expect(status().textContent).not.toContain('Errno');

    socket = search('zebra4');
    socket.drop(1006);
    await waitFor(() => expect(status().textContent).toContain('Lost the connection to the search.'));
    socket = search('zebra5');
    socket.drop(1008, 'Authentication required');
    await waitFor(() => expect(status().textContent).toContain('You’re signed out.'));
    expect(within(status()).getByRole('link', { name: 'Sign in again' }).getAttribute('href')).toMatch(/^\/login\?next=%2F/);
  });

  it('checks the text and the pattern before searching', async () => {
    await renderScreen('/search');
    fireEvent.submit(screen.getByRole('search', { name: 'Search' }));
    expect(await screen.findByText('Type something to find.')).toBeTruthy();
    fireEvent.input(screen.getByRole('textbox', { name: 'Which files' }), { target: { value: 'a/../b' } });
    fireEvent.input(box(), { target: { value: 'x' } });
    fireEvent.submit(screen.getByRole('search', { name: 'Search' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The pattern can’t use .. to leave your files.');
    fireEvent.click(screen.getByRole('button', { name: 'Markdown (.md)' }));
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Which files' }).value).toBe('**/*.md');
    expect(sockets.opened).toHaveLength(0);
  });

  it('runs the search in the address, and shows it again on the way back', async () => {
    await renderScreen('/search?q=tax&pattern=**/*.txt');
    const socket = sockets.last('/search/ws');
    socket.accept();
    expect(socket.sent).toEqual([{ pattern: '**/*.txt', search_text: 'tax', search_mode: 'content' }]);
    socket.push({ type: 'match', file_path: 'a.txt', line_number: 1, line_content: 'tax' });
    socket.push({ type: 'search_complete', matches: 1, files_searched: 1 });
    await waitFor(() => expect(status().textContent).toContain('1 match in 1 file.'));
    cleanup();
    await renderScreen('/search?q=tax&pattern=**/*.txt');
    expect(within(await results()).getByRole('link', { name: 'a.txt' })).toBeTruthy();
    expect(sockets.opened).toHaveLength(1);
  });

  it('says so when the admin has switched search off', async () => {
    flags['super_search'] = false;
    await renderScreen('/search?q=tax');
    expect(await screen.findByText('Search is off')).toBeTruthy();
    expect(sockets.opened).toHaveLength(0);
  });
});

describe('search helpers', () => {
  it('marks what matched, cuts long lines, and round-trips the address', () => {
    expect(pieces('A tax, a Tax', 'tax', false)).toEqual([
      { text: 'A ', hit: false },
      { text: 'tax', hit: true },
      { text: ', a Tax', hit: false },
    ]);
    expect(pieces('Report.PDF', 'report', true)[0]).toEqual({ text: 'Report', hit: true });
    expect(pieces('rep*.pdf', 'rep*', true)).toEqual([{ text: 'rep*.pdf', hit: false }]);
    const long = `${'x'.repeat(1000)}needle${'y'.repeat(1000)}`;
    const cut = pieces(long, 'needle', false);
    expect(cut[0]?.text).toBe('…');
    expect(cut.at(-1)?.text).toBe('…');
    expect(cut.map((piece) => piece.text).join('').length).toBeLessThan(330);
    expect(cut.some((piece) => piece.hit && piece.text === 'needle')).toBe(true);

    expect(folderPattern('/Docs/2026/')).toBe('Docs/2026/**/*');
    expect(fileUrl('a b/c?.txt')).toBe('/files/a%20b/c%3F.txt');
    const asked = queryFrom({ q: ' tax ', mode: 'filename', path: 'Docs' });
    expect(asked).toEqual({ text: 'tax', mode: 'filename', pattern: 'Docs/**/*' });
    expect(urlFor(asked!, 'Docs')).toBe('/search?q=tax&mode=filename&path=Docs');
    expect(queryFrom({})).toBeNull();
  });

  it('offers the command bar a search inside files and by name', async () => {
    // Loaded here: a top-level import would load the real '@shell' before the mock.
    const { offers } = await import('./search');
    expect(offers('t')).toEqual([]);
    expect(offers('tax').map((hit) => [hit.title, hit.ref.url])).toEqual([
      ['Search inside files for “tax”', '/search?q=tax'],
      ['Find files named “tax”', '/search?q=tax&mode=filename'],
    ]);
  });
});
