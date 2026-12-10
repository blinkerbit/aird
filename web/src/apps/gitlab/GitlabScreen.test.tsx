// The GitLab page against a fake Aird: gating, linking a folder (and where an
// inherited link lives), the token, the folder's files with their tickets and
// comments, merge requests, the board and the overview.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { fakeSockets, type FakeSockets } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { toasts } from '@kit/toast';
import type * as Shell from '@shell';
import { isBusy } from '@shell';
import GitlabScreen from './GitlabScreen';
import { crash, FakeGitlab, refuse } from './test-server';
import { forgetDrafts } from './ui/drafts';
import { forgetAll } from './ui/resource';

const engine = vi.hoisted(() => ({ http: null as FakeGitlab['http'] | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));

const shell = vi.hoisted(() => {
  const state: { me: unknown; urls: string[]; go: ((url: string) => void) | null; picked: string | null } = { me: null, urls: [], go: null, picked: null };
  return state;
});
vi.mock('@shell', async (importOriginal) => ({
  ...(await importOriginal<typeof Shell>()),
  useMe: () => shell.me,
  navigate: (url: string, options: { replace?: boolean } = {}) => {
    shell.urls.push(`${options.replace ? 'replace' : 'push'} ${url}`);
    shell.go?.(url);
  },
  pickFolder: () => Promise.resolve(shell.picked),
}));

const ADAM = {
  user: { username: 'adam', displayName: 'Adam', avatarUrl: '', isAdmin: true },
  plugins: { gitlab: true },
  flags: {},
  mail: { primary: null, shared: [] },
};

const ISSUE_12 = { iid: 12, title: 'Login page is slow', web_url: 'https://gitlab.example.org/team/app/-/issues/12', state: 'opened', paths: ['docs/README.md'] };

let server: FakeGitlab;
let sockets: FakeSockets;

function Page({ start }: Readonly<{ start: string }>) {
  const [url, setUrl] = useState(start);
  shell.go = setUrl;
  const query = Object.fromEntries(new URL(url, 'http://aird.test').searchParams);
  return (
    <>
      <GitlabScreen params={{}} query={query} />
      <DialogHost />
    </>
  );
}

function show(url = '/gitlab?path=Work') {
  return render(<Page start={url} />);
}

const lastToast = () => toasts.value.at(-1)?.message;

function type(field: HTMLElement, value: string) {
  fireEvent.input(field, { target: { value } });
}

beforeEach(() => {
  server = new FakeGitlab();
  server.folders.set('', [{ name: 'Work', isDir: true }, { name: 'notes.txt', size: 10 }]);
  server.folders.set('Work', [
    { name: 'app', isDir: true },
    { name: 'README.md', size: 1200 },
    { name: 'design.pdf', size: 5000 },
  ]);
  server.folders.set('Work/app', [{ name: 'main.py', size: 100 }]);
  engine.http = server.http;
  vi.stubGlobal('XMLHttpRequest', server.Xhr);
  sockets = fakeSockets();
  shell.me = ADAM;
  shell.urls = [];
  shell.picked = null;
  forgetAll();
  forgetDrafts();
});

afterEach(() => {
  sockets.restore();
  vi.unstubAllGlobals();
  toasts.value = [];
});

describe('opening the page', () => {
  it("says so when GitLab isn't on for this person", async () => {
    shell.me = { ...ADAM, plugins: {} };
    show();
    expect(await screen.findByText("GitLab isn't on for you")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Admin → Plugins' })).toBeTruthy();
    expect(server.requests).toHaveLength(0);
  });

  it('shows the folder from the deep link, with crumbs back up', async () => {
    show('/gitlab?path=%2FWork%2F%2Fapp%2F');
    expect(await screen.findByRole('heading', { level: 1, name: 'GitLab' })).toBeTruthy();
    await waitFor(() => expect(shell.urls).toContain('replace /gitlab?path=Work%2Fapp'));
    const crumbs = screen.getByRole('navigation', { name: 'Folder' });
    expect(within(crumbs).getByRole('link', { name: 'Home' }).getAttribute('href')).toBe('/gitlab');
    expect(within(crumbs).getByText('app').getAttribute('aria-current')).toBe('page');
    fireEvent.click(within(crumbs).getByRole('link', { name: 'Work' }));
    expect(shell.urls.at(-1)).toBe('replace /gitlab?path=Work');
  });

  it('chooses another folder in Files', async () => {
    shell.picked = 'Work/app';
    show('/gitlab');
    fireEvent.click(await screen.findByRole('button', { name: 'Choose folder' }));
    await waitFor(() => expect(shell.urls.at(-1)).toBe('replace /gitlab?path=Work%2Fapp'));
  });

  it("says when the folder's link can't load, and tries again", async () => {
    server.failNext(crash(), 'GET', 'status');
    show();
    expect(await screen.findByText("Couldn't load this folder's GitLab link")).toBeTruthy();
    expect(screen.getByText('Something went wrong on the server, often an error from GitLab. Try again.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText("This folder isn't linked to GitLab.")).toBeTruthy();
  });

  it('keeps %, # and non-ASCII names intact in the deep link, the links and the requests', async () => {
    const folder = 'Work/Q1 100% #2 Über';
    const file = 'Plan #1 – Ä.md';
    server.folders.set(folder, [{ name: file, size: 12 }]);
    server.link('Work');
    server.comment(`${folder}/${file}`, { body: 'Special' });
    show(`/gitlab?path=${encodeURIComponent(folder)}`);
    const crumbs = await screen.findByRole('navigation', { name: 'Folder' });
    expect(within(crumbs).getByText('Q1 100% #2 Über').getAttribute('aria-current')).toBe('page');
    // Already clean: the URL isn't rewritten.
    expect(shell.urls).toEqual([]);
    fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
    expect(shell.urls.at(-1)).toBe('replace /gitlab?path=Work%2FQ1+100%25+%232+%C3%9Cber&tab=files');
    const row = await screen.findByRole('link', { name: /^Plan #1 – Ä\.md/ });
    expect(row.getAttribute('href')).toBe('/gitlab?path=Work%2FQ1+100%25+%232+%C3%9Cber&tab=files&open=Plan+%231+%E2%80%93+%C3%84.md');
    expect(server.requests.some((request) => request.path === `/api/files/${folder}`)).toBe(true);
    fireEvent.click(row);
    const detail = await screen.findByRole('article', { name: file });
    expect(await within(detail).findByText('Special')).toBeTruthy();
    expect(server.calls('GET', 'comments').at(-1)?.query.get('path')).toBe(`${folder}/${file}`);
    expect(server.calls('GET', 'folder-meta').at(-1)?.query.getAll('name')).toEqual([file]);
    expect(within(detail).getByRole('link', { name: 'Open in Files' }).getAttribute('href')).toBe(
      '/files/Work/Q1%20100%25%20%232%20%C3%9Cber/Plan%20%231%20%E2%80%93%20%C3%84.md',
    );
    const query = new URLSearchParams({ path: [folder, file].join('/') }).toString();
    expect(sockets.last('/ws/file-comments').path).toBe(`/ws/file-comments?${query}`);
  });

  it('opens the folder of a file path, with the file open', async () => {
    show('/gitlab?path=Work%2FREADME.md');
    await waitFor(() => expect(shell.urls).toContain('replace /gitlab?path=Work&tab=files&open=README.md'));
    expect(await screen.findByRole('heading', { level: 2, name: 'README.md' })).toBeTruthy();
  });
});

describe('linking a folder', () => {
  it('offers to link an unlinked folder, and asks nothing of GitLab', async () => {
    show();
    expect(await screen.findByText("This folder isn't linked to GitLab.")).toBeTruthy();
    expect(await screen.findByText('Tickets that mention a file show next to it.')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Merge requests' }));
    expect(shell.urls.at(-1)).toBe('replace /gitlab?path=Work&tab=mrs');
    expect(await screen.findByText('Then you see merge requests here.')).toBeTruthy();
    expect(server.calls('GET', 'mrs')).toHaveLength(0);
    expect(server.calls('GET', 'dashboard')).toHaveLength(1);
  });

  it('checks the form, then saves the link', async () => {
    show();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Link to GitLab' }))[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Link Work to GitLab' });
    type(within(dialog).getByLabelText('GitLab address'), 'http://gitlab.example.org');
    type(within(dialog).getByLabelText('Board number'), '0');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save link' }));
    expect(await within(dialog).findByText('Use an https:// address: your GitLab token is sent there.')).toBeTruthy();
    expect(within(dialog).getByText('Enter the code project, such as group/app.')).toBeTruthy();
    expect(within(dialog).getByText('Board numbers go from 1 to 10,000,000.')).toBeTruthy();
    expect(server.calls('PUT', 'bindings')).toHaveLength(0);

    type(within(dialog).getByLabelText('GitLab address'), 'gitlab.example.org');
    type(within(dialog).getByLabelText(/^Code project/), 'https://gitlab.example.org/team/app/-/tree/main');
    type(within(dialog).getByLabelText('Board number'), '3');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save link' }));
    await waitFor(() => expect(server.calls('PUT', 'bindings')).toHaveLength(1));
    const put = server.calls('PUT', 'bindings')[0];
    expect(put?.query.get('path')).toBe('Work');
    expect(put?.body).toEqual({ gitlab_host: 'https://gitlab.example.org', code_project: 'team/app', issues_project: 'team/app', board_iid: '3', repo_path_prefix: '' });
    expect(put?.headers['X-XSRFToken']).toBe('test-xsrf');
    await waitFor(() => expect(lastToast()).toBe('Work is linked to GitLab'));
    expect(await screen.findByRole('link', { name: 'team/app' })).toBeTruthy();
  });

  it("shows the server's refusal at its field", async () => {
    server.failNext(refuse(400, 'board_iid out of range'), 'PUT', 'bindings');
    show();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Link to GitLab' }))[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Link Work to GitLab' });
    type(within(dialog).getByLabelText(/^Code project/), 'team/app');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save link' }));
    expect(await within(dialog).findByText('board_iid out of range')).toBeTruthy();
  });

  it('says where an inherited link is set, and goes there to change it', async () => {
    server.link('Work', { board_iid: 3 });
    show('/gitlab?path=Work%2Fapp');
    const owner = await screen.findByRole('link', { name: 'linked on Work' });
    fireEvent.click(screen.getByRole('button', { name: 'Link settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Link Work/app to GitLab' });
    expect(within(dialog).getByText(/This folder follows the link set on Work\./)).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Remove link' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit the link on Work instead' }));
    expect(shell.urls.at(-1)).toBe('replace /gitlab?path=Work');
    expect(owner).toBeTruthy();
  });

  it('asks before leaving edited settings for the folder that holds the link', async () => {
    server.link('Work');
    show('/gitlab?path=Work%2Fapp');
    fireEvent.click(await screen.findByRole('button', { name: 'Link settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Link Work/app to GitLab' });
    type(within(dialog).getByLabelText('Board number'), '9');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit the link on Work instead' }));
    const keep = await screen.findByRole('dialog', { name: 'Discard your changes to the link?' });
    fireEvent.click(within(keep).getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Discard your changes to the link?' })).toBeNull());
    expect(within(dialog).getByLabelText<HTMLInputElement>('Board number').value).toBe('9');
    expect(shell.urls).not.toContain('replace /gitlab?path=Work');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Edit the link on Work instead' }));
    const discard = await screen.findByRole('dialog', { name: 'Discard your changes to the link?' });
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(shell.urls.at(-1)).toBe('replace /gitlab?path=Work'));
    expect(server.calls('PUT', 'bindings')).toHaveLength(0);
  });

  it("removes a folder's own link after asking", async () => {
    server.link('Work');
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Link settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'GitLab link of Work' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove link' }));
    const confirm = await screen.findByRole('dialog', { name: 'Remove the GitLab link from Work?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove link' }));
    await waitFor(() => expect(server.calls('DELETE', 'bindings')).toHaveLength(1));
    await waitFor(() => expect(lastToast()).toBe('Removed the GitLab link from Work'));
    expect(await screen.findByText("This folder isn't linked to GitLab.")).toBeTruthy();
  });
});

describe('the token', () => {
  it('asks for a token when there is none, and saves it', async () => {
    server.link('Work');
    server.tokenConfigured = false;
    show();
    expect(await screen.findByText('No GitLab token: tickets, CI, merge requests and the board need one.')).toBeTruthy();
    expect(server.calls('GET', 'pipelines')).toHaveLength(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Add GitLab token' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Your GitLab token' });
    expect(within(dialog).getByRole('link', { name: /Make a token on gitlab.example.org/ }).getAttribute('href')).toBe(
      'https://gitlab.example.org/-/user_settings/personal_access_tokens?name=Aird&scopes=api',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save token' }));
    expect(await within(dialog).findByText('Paste your token.')).toBeTruthy();
    type(within(dialog).getByLabelText(/^Personal access token/), 'glpat-secret');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save token' }));
    await waitFor(() => expect(server.calls('PUT', 'token')[0]?.body).toEqual({ token: 'glpat-secret' }));
    await waitFor(() => expect(lastToast()).toBe('Saved your GitLab token'));
    expect(await screen.findByText('passed')).toBeTruthy();
    // Status and pipeline number link to the pipeline; the ref follows.
    const pipeline = screen.getByRole('link', { name: /passed.*#77/ });
    expect(pipeline.getAttribute('href')).toBe('https://gitlab.example.org/team/app/-/pipelines/501');
    expect(screen.getByText('main')).toBeTruthy();
    expect(screen.queryByText('No GitLab token: tickets, CI, merge requests and the board need one.')).toBeNull();
  });

  it('keeps an unsent comment open while the token changes, reading the status again in place', async () => {
    server.link('Work');
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    const field = await within(detail).findByLabelText<HTMLTextAreaElement>('Add a comment');
    type(field, 'Half-written');
    const statusReads = server.calls('GET', 'status').length;
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Change GitLab token' }));
    const dialog = await screen.findByRole('dialog', { name: 'Your GitLab token' });
    type(within(dialog).getByLabelText(/^Personal access token/), 'glpat-new');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save token' }));
    await waitFor(() => expect(lastToast()).toBe('Saved your GitLab token'));
    expect(server.calls('GET', 'status').length).toBeGreaterThan(statusReads);
    expect(screen.queryByRole('status', { name: 'Loading GitLab…' })).toBeNull();
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe('Half-written');
  });

  it('says when GitLab refuses the token', async () => {
    server.link('Work');
    server.route('GET', 'dashboard', () => refuse(409, '{"message":"401 Unauthorized"}', 'gitlab_token_refused'));
    show();
    expect(await screen.findByText('GitLab refused the token')).toBeTruthy();
    expect(screen.getByText('GitLab refused the token. It may have expired or lack the api scope: add a new one.')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Change GitLab token' }).length).toBeGreaterThan(0);
  });
});

describe('files, tickets and comments', () => {
  beforeEach(() => {
    server.link('Work');
    server.issues.set('README.md', [ISSUE_12]);
    server.comment('Work/README.md', { author_username: 'ben', body: 'Check the intro' });
  });

  it('lists the entries with their tickets and comments, and opens a file', async () => {
    show('/gitlab?path=Work&tab=files');
    const row = await screen.findByRole('link', { name: /README\.md/ });
    await waitFor(() => expect(within(row).getByTitle('1 ticket')).toBeTruthy());
    expect(within(row).getByTitle('1 comment')).toBeTruthy();
    const names = server.calls('GET', 'folder-meta')[0]?.query.getAll('name');
    expect(names).toEqual(['app', 'design.pdf', 'README.md']);
    fireEvent.click(row);
    expect(shell.urls.at(-1)).toBe('push /gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    expect(within(detail).getByRole('link', { name: /#12 Login page is slow/ }).getAttribute('href')).toBe(ISSUE_12.web_url);
    expect(within(detail).getByText('mentions docs/README.md')).toBeTruthy();
    expect(await within(detail).findByText('Check the intro')).toBeTruthy();
    expect(within(detail).getByText('ben')).toBeTruthy();
    expect(within(detail).getByRole('link', { name: 'Open in Files' }).getAttribute('href')).toBe('/files/Work/README.md');
  });

  it('posts a comment about the newest ticket, and shows ones that arrive live', async () => {
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    await within(detail).findByText('Check the intro');
    const about = await within(detail).findByLabelText<HTMLSelectElement>('About');
    expect(about.value).toBe('12');
    type(within(detail).getByLabelText('Add a comment'), '  Looks fine  ');
    fireEvent.click(within(detail).getByRole('button', { name: 'Post' }));
    expect(await within(detail).findByText('Looks fine')).toBeTruthy();
    expect(server.calls('POST', 'comments')[0]?.body).toEqual({ body: 'Looks fine', gitlab_issue_iid: 12 });
    expect(server.calls('POST', 'comments')[0]?.query.get('path')).toBe('Work/README.md');

    const socket = sockets.last('/ws/file-comments');
    expect(socket.path).toBe('/ws/file-comments?path=Work%2FREADME.md');
    act(() => socket.accept());
    act(() => socket.push({ type: 'comment_created', comment: { id: 'live1', author_username: 'cleo', body: 'From cleo', created_at: new Date().toISOString() } }));
    expect(await within(detail).findByText('From cleo')).toBeTruthy();
    act(() => socket.push({ type: 'comment_deleted', id: 'live1' }));
    await waitFor(() => expect(within(detail).queryByText('From cleo')).toBeNull());
  });

  it('checks a comment before posting it: not empty, 8000 characters at most', async () => {
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    const field = await within(detail).findByLabelText('Add a comment');
    fireEvent.click(within(detail).getByRole('button', { name: 'Post' }));
    expect(await within(detail).findByText('Write something first.')).toBeTruthy();
    type(field, 'x'.repeat(8001));
    expect(await within(detail).findByText('Comments can be 8000 characters at most.')).toBeTruthy();
    fireEvent.click(within(detail).getByRole('button', { name: 'Post' }));
    expect(server.calls('POST', 'comments')).toHaveLength(0);
  });

  it('reads the comments again when you come back to the page', async () => {
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    await within(detail).findByText('Check the intro');
    server.comment('Work/README.md', { author_username: 'cleo', body: 'Written meanwhile' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000);
    try {
      fireEvent.focus(globalThis.window);
      expect(await within(detail).findByText('Written meanwhile')).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });

  it('says when the tickets could not be looked up, and tries again', async () => {
    server.failNext(crash(), 'GET', 'cached-issues');
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    expect(
      await within(detail).findByText("Couldn't look up tickets: Something went wrong on the server, often an error from GitLab. Try again."),
    ).toBeTruthy();
    expect(within(detail).queryByText('No open ticket mentions this file.')).toBeNull();
    expect(within(detail).getByText("Tickets couldn't be looked up, so this comment won't be tied to one.")).toBeTruthy();
    expect(within(detail).queryByLabelText('About')).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: 'Try again' }));
    expect(await within(detail).findByRole('link', { name: /#12 Login page is slow/ })).toBeTruthy();
    expect(within(detail).queryByText("Tickets couldn't be looked up, so this comment won't be tied to one.")).toBeNull();
    expect(within(detail).getByLabelText<HTMLSelectElement>('About').value).toBe('12');
  });

  it('opens an entry from the URL while the folder is still loading, without calling it missing', async () => {
    const release = server.holdFolders();
    show('/gitlab?path=Work&tab=files&open=app');
    const detail = await screen.findByRole('article', { name: 'app' });
    expect(within(detail).queryByText("This isn't in the folder any more. Its comments still show.")).toBeNull();
    expect(within(detail).getByRole('link', { name: 'Open in Files' })).toBeTruthy();
    expect(detail.querySelector('[data-icon="file"]')).toBeNull();
    act(() => release());
    await waitFor(() => expect(within(detail).getByRole('link', { name: 'Open in Files' }).getAttribute('href')).toBe('/files/Work/app/'));
    expect(detail.querySelector('[data-icon="folder"]')).toBeTruthy();
  });

  it('opens an entry when the listing failed, and looks up its tickets alone', async () => {
    server.failFolder('Work');
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    expect(await within(detail).findByRole('link', { name: /#12 Login page is slow/ })).toBeTruthy();
    expect(server.calls('GET', 'cached-issues').at(-1)?.query.getAll('name')).toEqual(['README.md']);
    expect(within(detail).queryByText("This isn't in the folder any more. Its comments still show.")).toBeNull();
    expect(within(detail).getByRole('link', { name: 'Open in Files' }).getAttribute('href')).toBe('/files/Work/README.md');
  });

  it("looks up the tickets of an entry past the folder's first 500 alone", async () => {
    const names = Array.from({ length: 505 }, (_, index) => `f${String(index + 1).padStart(4, '0')}.txt`);
    server.folders.set('Work/big', names.map((name) => ({ name, size: 1 })));
    server.issues.set('f0503.txt', [ISSUE_12]);
    show('/gitlab?path=Work%2Fbig&tab=files&open=f0503.txt');
    const detail = await screen.findByRole('article', { name: 'f0503.txt' });
    expect(await within(detail).findByRole('link', { name: /#12 Login page is slow/ })).toBeTruthy();
    const asked = server.calls('GET', 'cached-issues').map((call) => call.query.getAll('name'));
    expect(asked).toContainEqual(['f0503.txt']);
    expect(asked.flat().filter((name) => name === 'f0503.txt')).toHaveLength(1);
  });

  it('says when an entry is no longer in the folder', async () => {
    show('/gitlab?path=Work&tab=files&open=gone.txt');
    const detail = await screen.findByRole('article', { name: 'gone.txt' });
    expect(await within(detail).findByText("This isn't in the folder any more. Its comments still show.")).toBeTruthy();
    expect(within(detail).queryByRole('link', { name: 'Open in Files' })).toBeNull();
  });

  it('keeps unsent comments across tabs and entries, and holds reloads back meanwhile', async () => {
    show('/gitlab?path=Work&tab=files&open=README.md');
    let detail = await screen.findByRole('article', { name: 'README.md' });
    type(await within(detail).findByLabelText('Add a comment'), 'About the intro');
    fireEvent.change(await within(detail).findByLabelText('About'), { target: { value: '' } });
    expect(isBusy()).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: 'Merge requests' }));
    await screen.findByRole('link', { name: /!7 Speed up login/ });
    fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
    fireEvent.click(await screen.findByRole('link', { name: /^design\.pdf/ }));
    const other = await screen.findByRole('article', { name: 'design.pdf' });
    expect((await within(other).findByLabelText<HTMLTextAreaElement>('Add a comment')).value).toBe('');
    fireEvent.click(screen.getByRole('link', { name: /^README\.md/ }));
    detail = await screen.findByRole('article', { name: 'README.md' });
    expect((await within(detail).findByLabelText<HTMLTextAreaElement>('Add a comment')).value).toBe('About the intro');
    expect((await within(detail).findByLabelText<HTMLSelectElement>('About')).value).toBe('');
    fireEvent.click(within(detail).getByRole('button', { name: 'Post' }));
    expect(await within(detail).findByText('About the intro')).toBeTruthy();
    // "No ticket", picked before the tabs changed, still holds.
    expect(server.calls('POST', 'comments')[0]?.body).toEqual({ body: 'About the intro' });
    expect(within(detail).getByLabelText<HTMLTextAreaElement>('Add a comment').value).toBe('');
    expect(isBusy()).toBe(false);
  });

  it('keeps an unsaved edit of a comment across entries, and drops it when the comment is deleted', async () => {
    const mine = server.comment('Work/README.md', { author_username: 'adam', body: 'Mine' });
    show('/gitlab?path=Work&tab=files&open=README.md');
    let detail = await screen.findByRole('article', { name: 'README.md' });
    let item = (await within(detail).findByText('Mine')).closest('li')!;
    fireEvent.click(within(item).getByRole('button', { name: 'Comment actions' }));
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Edit' }));
    type(within(item).getByLabelText('Edit comment'), 'Mine, half edited');
    fireEvent.click(screen.getByRole('link', { name: /^design\.pdf/ }));
    await screen.findByRole('article', { name: 'design.pdf' });
    fireEvent.click(screen.getByRole('link', { name: /^README\.md/ }));
    detail = await screen.findByRole('article', { name: 'README.md' });
    const field = await within(detail).findByLabelText<HTMLTextAreaElement>('Edit comment');
    expect(field.value).toBe('Mine, half edited');
    expect(isBusy()).toBe(true);
    item = field.closest('li')!;
    act(() => sockets.last('/ws/file-comments').push({ type: 'comment_deleted', id: mine['id'] }));
    await waitFor(() => expect(item.isConnected).toBe(false));
    expect(isBusy()).toBe(false);
  });

  it('reads the comments again once the socket has joined, not when it merely opens', async () => {
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    await within(detail).findByText('Check the intro');
    const reads = server.calls('GET', 'comments').length;
    const socket = sockets.last('/ws/file-comments');
    act(() => socket.accept());
    server.comment('Work/README.md', { author_username: 'cleo', body: 'Before joining' });
    expect(server.calls('GET', 'comments')).toHaveLength(reads);
    act(() => socket.push({ type: 'comments_ready', path: 'Work/README.md' }));
    expect(await within(detail).findByText('Before joining')).toBeTruthy();
    expect(server.calls('GET', 'comments')).toHaveLength(reads + 1);
  });

  it('says when a comment could not be sent because it was too big', async () => {
    server.failNext(refuse(413, 'JSON request body too large', 'too_large'), 'POST', 'comments');
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    type(await within(detail).findByLabelText('Add a comment'), 'Hello');
    fireEvent.click(within(detail).getByRole('button', { name: 'Post' }));
    expect(await within(detail).findByText("Couldn't post: That is too big to send.")).toBeTruthy();
  });

  it('edits, posts to GitLab and deletes your own comment', async () => {
    const mine = server.comment('Work/README.md', { author_username: 'adam', body: 'Mine' });
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    const item = (await within(detail).findByText('Mine')).closest('li')!;
    const menuOf = async (li: HTMLElement) => {
      fireEvent.click(within(li).getByRole('button', { name: 'Comment actions' }));
      return screen.findByRole('menu');
    };

    fireEvent.click(within(await menuOf(item)).getByRole('menuitem', { name: 'Edit' }));
    type(within(item).getByLabelText('Edit comment'), 'Mine, edited');
    fireEvent.click(within(item).getByRole('button', { name: 'Save' }));
    expect(await within(detail).findByText('Mine, edited')).toBeTruthy();
    expect(server.calls('PATCH', `comments/${String(mine['id'])}`)[0]?.body).toEqual({ body: 'Mine, edited' });

    fireEvent.click(within(item).getByRole('button', { name: 'Post to GitLab' }));
    const promote = await screen.findByRole('dialog', { name: 'Post to a GitLab issue' });
    expect(within(promote).getByLabelText<HTMLInputElement>('#12 Login page is slow').checked).toBe(true);
    expect(within(promote).getByText(/\*\*Aird comment\*\* on `Work\/README.md` by adam:/)).toBeTruthy();
    fireEvent.click(within(promote).getByRole('button', { name: 'Post to #12' }));
    await waitFor(() => expect(server.calls('POST', `comments/${String(mine['id'])}/promote`)[0]?.body).toEqual({ gitlab_issue_iid: 12 }));
    await waitFor(() => expect(lastToast()).toBe('Posted to #12 on GitLab'));
    expect((await within(item).findByRole('link', { name: 'on #12 in GitLab' })).getAttribute('href')).toBe(`${ISSUE_12.web_url}#note_9001`);

    fireEvent.click(within(await menuOf(item)).getByRole('menuitem', { name: 'Delete' }));
    const confirm = await screen.findByRole('dialog', { name: 'Delete this comment?' });
    expect(within(confirm).getByText('The copy posted to GitLab stays there.')).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(within(detail).queryByText('Mine, edited')).toBeNull());
    expect(server.calls('DELETE', `comments/${String(mine['id'])}`)).toHaveLength(1);
    expect(lastToast()).toBe('Comment deleted');
  });

  it("can't edit someone else's comment, only delete it on your files", async () => {
    show('/gitlab?path=Work&tab=files&open=README.md');
    const detail = await screen.findByRole('article', { name: 'README.md' });
    const item = (await within(detail).findByText('Check the intro')).closest('li')!;
    fireEvent.click(within(item).getByRole('button', { name: 'Comment actions' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map((entry) => entry.textContent)).toEqual(['Delete']);
  });
});

describe('merge requests', () => {
  beforeEach(() => {
    server.link('Work');
  });

  it('lists them, opens one with its pipeline and comments, and comments on it', async () => {
    show('/gitlab?path=Work&tab=mrs');
    const row = await screen.findByRole('link', { name: /!7 Speed up login/ });
    expect(within(row).getByText('Ready to merge')).toBeTruthy();
    expect(within(screen.getByRole('link', { name: /!8 Draft: new board/ })).getByText('Draft')).toBeTruthy();
    fireEvent.click(row);
    expect(shell.urls.at(-1)).toBe('push /gitlab?path=Work&tab=mrs&mr=7');
    const detail = await screen.findByRole('article', { name: '!7 Speed up login' });
    expect(within(detail).getByText('Caches the session lookup.')).toBeTruthy();
    expect(within(detail).getByText('running')).toBeTruthy();
    expect(within(detail).getByText('Looks good')).toBeTruthy();
    expect(within(detail).queryByText('added 1 commit')).toBeNull();
    type(within(detail).getByLabelText('Comment'), 'Merging after lunch');
    fireEvent.click(within(detail).getByRole('button', { name: 'Comment' }));
    expect(await within(detail).findByText('Merging after lunch')).toBeTruthy();
    expect(server.calls('POST', 'mrs/7/notes')[0]?.body).toEqual({ body: 'Merging after lunch' });
    expect(lastToast()).toBe('Commented on !7');
  });

  it('keeps an unsent comment on a merge request after closing it', async () => {
    show('/gitlab?path=Work&tab=mrs&mr=7');
    let detail = await screen.findByRole('article', { name: '!7 Speed up login' });
    type(within(detail).getByLabelText('Comment'), 'Merging after lunch');
    fireEvent.click(within(detail).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('article', { name: '!7 Speed up login' })).toBeNull());
    fireEvent.click(screen.getByRole('link', { name: /!7 Speed up login/ }));
    detail = await screen.findByRole('article', { name: '!7 Speed up login' });
    expect(within(detail).getByLabelText<HTMLTextAreaElement>('Comment').value).toBe('Merging after lunch');
  });

  it("says why they can't load", async () => {
    server.route('GET', 'mrs', () => refuse(404, '{"message":"404 Project Not Found"}'));
    show('/gitlab?path=Work&tab=mrs');
    expect(await screen.findByText("Couldn't load the merge requests")).toBeTruthy();
    expect(screen.getByText('404 Project Not Found')).toBeTruthy();
  });
});

describe('the board', () => {
  it('shows who has room and the lanes, flagging quiet cards', async () => {
    server.link('Work', { board_iid: 3 });
    show('/gitlab?path=Work&tab=board');
    expect(await screen.findByRole('heading', { name: 'Development' })).toBeTruthy();
    expect(screen.getByText('24 h of 80 h · 56 h free')).toBeTruthy();
    const open = screen.getByRole('region', { name: 'Open' });
    expect(within(open).getByRole('link', { name: /#13 Write docs/ })).toBeTruthy();
    const doing = screen.getByRole('region', { name: 'Doing' });
    const card = within(doing).getByRole('link', { name: /#12 Login page is slow/ }).closest('li')!;
    expect(card.hasAttribute('data-stale')).toBe(true);
    expect(within(card).getByText(/last comment 5 d ago/)).toBeTruthy();
    expect(screen.getByText('1 quiet for 3+ days')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open on GitLab' }).getAttribute('href')).toBe('https://gitlab.example.org/team/app/-/boards/3');
  });

  it('says when the server failed, and tries again', async () => {
    server.link('Work');
    server.failNext(crash(), 'GET', 'board');
    show('/gitlab?path=Work&tab=board');
    expect(await screen.findByText("Couldn't load the board")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Development' })).toBeTruthy();
  });
});

describe('the overview', () => {
  beforeEach(() => {
    server.link('Work');
    server.issues.set('README.md', [ISSUE_12]);
  });

  it('shows the GitLab account, newest tickets, merge requests and tickets for files here', async () => {
    show();
    expect(await screen.findByText('@adam-gl')).toBeTruthy();
    expect(screen.getByRole('link', { name: /!7 Speed up login/ }).getAttribute('href')).toBe('/gitlab?path=Work&tab=mrs&mr=7');
    const here = (await screen.findByRole('heading', { name: 'Tickets for files here' })).closest('section')!;
    const file = await within(here).findByRole('link', { name: 'README.md' });
    expect(within(here).getByRole('link', { name: /#12 Login page is slow/ })).toBeTruthy();
    fireEvent.click(file);
    expect(shell.urls.at(-1)).toBe('push /gitlab?path=Work&tab=files&open=README.md');
  });

  it('still shows what a refresh read after leaving the page and coming back', async () => {
    const first = show();
    const overview = await screen.findByRole('tabpanel', { name: 'Overview' });
    expect((await within(overview).findAllByRole('link', { name: /#12 Login page is slow/ })).length).toBeGreaterThan(0);
    server.newerIssues.push({ iid: 13, title: 'Search is down', web_url: 'https://gitlab.example.org/team/app/-/issues/13', state: 'opened', paths: [], labels: [], assignees: [] });
    fireEvent.click(screen.getAllByRole('button', { name: 'Refresh tickets' })[0]!);
    await waitFor(() => expect(lastToast()).toBe('Read 3 open tickets from GitLab'));
    expect((await within(overview).findAllByRole('link', { name: /#13 Search is down/ })).length).toBeGreaterThan(0);
    const reads = server.calls('GET', 'dashboard').length;
    first.unmount();
    show();
    // The answer kept from before the refresh is not the one shown.
    const again = await screen.findByRole('tabpanel', { name: 'Overview' });
    expect((await within(again).findAllByRole('link', { name: /#13 Search is down/ })).length).toBeGreaterThan(0);
    expect(server.calls('GET', 'dashboard')).toHaveLength(reads);
  });

  it('refreshes the tickets, and says when that failed', async () => {
    show();
    const refresh = await screen.findByRole('button', { name: 'Refresh tickets' });
    fireEvent.click(refresh);
    await waitFor(() => expect(lastToast()).toBe('Read 3 open tickets from GitLab'));
    expect(server.calls('POST', 'refresh')[0]?.query.get('path')).toBe('Work');
    server.failNext(crash(), 'POST', 'refresh');
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh tickets' }));
    await waitFor(() => expect(lastToast()).toBe("Couldn't refresh the tickets: Something went wrong on the server, often an error from GitLab. Try again."));
  });
});
