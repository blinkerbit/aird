// The GitLab page's pure parts: URLs and paths, the link form's checks,
// reading the server's answers, and the board's lanes.
import { describe, expect, it } from 'vitest';
import { applyCommentEvent, toCommentEvent } from '../ui/live';
import { toBoard, toComment, toDashboard, toMergeRequest, toStatus, type Board, type Comment } from './api';
import { isStale, lanesOf, loadShare } from './board';
import { checkDraft, ciTone, draftOf, fieldOfServerError, hostLabel, normalHost, noteUrl, projectFromInput, projectUrl, safeUrl, tokenPageUrl } from './format';
import { baseName, cleanPath, crumbsOf, filesHref, gitlabHref, mrOf, openOf, tabOf, trimSlashes } from './paths';

describe('paths and URLs', () => {
  it('cleans a folder the way the old page did', () => {
    expect(cleanPath('/Work//app/')).toBe('Work/app');
    expect(cleanPath('Work\\app\\.\\src')).toBe('Work/app/src');
    expect(cleanPath('Work/../etc')).toBe('');
    expect(cleanPath(undefined)).toBe('');
    expect(trimSlashes('//a/b//')).toBe('a/b');
    expect(baseName('Work/app')).toBe('app');
  });

  it('builds crumbs from the top down', () => {
    expect(crumbsOf('Work/app')).toEqual([
      { name: '', path: '' },
      { name: 'Work', path: 'Work' },
      { name: 'app', path: 'Work/app' },
    ]);
    expect(crumbsOf('')).toEqual([{ name: '', path: '' }]);
  });

  it('keeps the deep link Files uses, adding only what is not the default', () => {
    expect(gitlabHref({ path: 'Work/Q1 notes', tab: 'overview' })).toBe('/gitlab?path=Work%2FQ1+notes');
    expect(gitlabHref({ path: '', tab: 'overview' })).toBe('/gitlab');
    expect(gitlabHref({ path: 'Work', tab: 'files', open: 'README.md', mr: 4 })).toBe('/gitlab?path=Work&tab=files&open=README.md');
    expect(gitlabHref({ path: 'Work', tab: 'mrs', open: 'x', mr: 4 })).toBe('/gitlab?path=Work&tab=mrs&mr=4');
    expect(tabOf('board')).toBe('board');
    expect(tabOf('nope')).toBe('overview');
    expect(mrOf('12')).toBe(12);
    expect(mrOf('0')).toBeNull();
    expect(mrOf('1e3')).toBeNull();
    expect(openOf('a/b')).toBeNull();
    expect(openOf('.')).toBe('.');
    expect(openOf('README.md')).toBe('README.md');
    expect(filesHref('Work/Q1 notes', true)).toBe('/files/Work/Q1%20notes/');
    expect(filesHref('Work/a b.pdf', false)).toBe('/files/Work/a%20b.pdf');
    expect(filesHref('', true)).toBe('/files/');
  });
});

describe('the link form', () => {
  const draft = (fields: Partial<ReturnType<typeof draftOf>>) => ({ ...draftOf(null), ...fields });

  it('takes a project as typed, pasted or cloned', () => {
    expect(projectFromInput(' group/app ')).toBe('group/app');
    expect(projectFromInput('https://gitlab.com/group/sub/app/-/tree/main')).toBe('group/sub/app');
    expect(projectFromInput('git@gitlab.example.org:group/app.git')).toBe('group/app');
    expect(projectFromInput('https://gitlab.com/group/app.git')).toBe('group/app');
    expect(projectFromInput('12345')).toBe('12345');
  });

  it('needs a code project, an https host and a board number in range', () => {
    expect(checkDraft(draft({})).errors).toEqual({ codeProject: 'codeRequired' });
    expect(checkDraft(draft({ codeProject: 'g/a', host: 'http://gitlab.example.org' })).errors).toEqual({ host: 'hostHttps' });
    expect(checkDraft(draft({ codeProject: 'g/a', host: 'https://user:pw@gitlab.example.org' })).errors).toEqual({ host: 'hostShape' });
    expect(checkDraft(draft({ codeProject: 'g/a', boardIid: '0' })).errors).toEqual({ boardIid: 'boardRange' });
    expect(checkDraft(draft({ codeProject: 'g/a', boardIid: '10000001' })).errors).toEqual({ boardIid: 'boardRange' });
    expect(checkDraft(draft({ codeProject: 'g/a', boardIid: '2.5' })).errors).toEqual({ boardIid: 'boardNumber' });
    expect(checkDraft(draft({ codeProject: 'g/a b' })).errors).toEqual({ codeProject: 'projectShape' });
    expect(checkDraft(draft({ codeProject: 'g/a', repoPrefix: 'docs/../x' })).errors).toEqual({ repoPrefix: 'prefixShape' });
  });

  it('takes a host with a port as a host, not as a scheme', () => {
    const port = checkDraft(draft({ codeProject: 'g/a', host: 'gitlab.example.org:8443' }));
    expect(port.errors).toEqual({});
    expect(port.fields.gitlab_host).toBe('https://gitlab.example.org:8443');
    expect(checkDraft(draft({ codeProject: 'g/a', host: 'localhost:8080/' })).fields.gitlab_host).toBe('https://localhost:8080');
    expect(normalHost('HTTPS://gitlab.example.org')).toBe('HTTPS://gitlab.example.org');
    expect(checkDraft(draft({ codeProject: 'g/a', host: 'http://gitlab.example.org:8080' })).errors).toEqual({ host: 'hostHttps' });
    expect(checkDraft(draft({ codeProject: 'g/a', host: 'javascript:alert(1)' })).errors).toEqual({ host: 'hostShape' });
  });

  it('sends what the server stores', () => {
    const checked = checkDraft(draft({ host: 'gitlab.example.org/', codeProject: 'https://gitlab.example.org/team/app', boardIid: ' 12 ', repoPrefix: '/docs/api/' }));
    expect(checked.errors).toEqual({});
    expect(checked.fields).toEqual({
      gitlab_host: 'https://gitlab.example.org',
      code_project: 'team/app',
      issues_project: 'team/app',
      board_iid: '12',
      repo_path_prefix: 'docs/api',
    });
  });

  it('fills the form from a link, leaving the issues project empty when it is the code project', () => {
    const binding = toStatus({ binding: { folder_rel_path: 'Work', gitlab_host: 'https://g.example', code_project: 'a/b', issues_project: 'a/b', board_iid: 3 } }).binding;
    expect(draftOf(binding)).toEqual({ host: 'https://g.example', codeProject: 'a/b', issuesProject: '', boardIid: '3', repoPrefix: '' });
  });

  it("points the server's refusals at their field", () => {
    expect(fieldOfServerError('code_project is required')).toBe('codeProject');
    expect(fieldOfServerError('board_iid out of range')).toBe('boardIid');
    expect(fieldOfServerError('Database connection not available')).toBeNull();
  });
});

describe('links out to GitLab', () => {
  it('only follows http(s)', () => {
    expect(safeUrl('javascript:alert(1)')).toBeNull();
    expect(safeUrl('https://gitlab.com/a/b/-/issues/1')).toBe('https://gitlab.com/a/b/-/issues/1');
    expect(projectUrl('https://gitlab.example.org/', 'team/my app')).toBe('https://gitlab.example.org/team/my%20app');
    expect(tokenPageUrl('https://gitlab.com')).toBe('https://gitlab.com/-/user_settings/personal_access_tokens?name=Aird&scopes=api');
    expect(noteUrl('https://gitlab.com/a/b/-/issues/4#x', 99)).toBe('https://gitlab.com/a/b/-/issues/4#note_99');
    expect(hostLabel('https://gitlab.example.org:8443/')).toBe('gitlab.example.org:8443');
    expect(ciTone('success')).toBe('success');
    expect(ciTone('canceled')).toBe('error');
    expect(ciTone('running')).toBe('running');
    expect(ciTone('skipped')).toBe('neutral');
  });
});

describe("reading the server's answers", () => {
  it('reads the status and its link', () => {
    const status = toStatus({
      enabled: true,
      is_self: true,
      can_write: true,
      owner_username: 'adam',
      path: 'Work/app',
      token_configured: false,
      binding: { folder_rel_path: 'Work', gitlab_host: '', code_project: 'team/app', issues_project: '', board_iid: '7', repo_path_prefix: 'src' },
    });
    expect(status.canWrite).toBe(true);
    expect(status.tokenConfigured).toBe(false);
    expect(status.binding).toMatchObject({ folder: 'Work', host: 'https://gitlab.com', codeProject: 'team/app', issuesProject: 'team/app', boardIid: 7, repoPrefix: 'src' });
    expect(toStatus(null)).toMatchObject({ binding: null, canWrite: false, tokenConfigured: false });
  });

  it('reads comments and leaves out broken ones', () => {
    expect(toComment({ id: 'c1', author_username: 'ben', body: 'Hi', created_at: '2026-12-01T10:00:00Z', gitlab_issue_iid: 4, gitlab_note_id: null })).toMatchObject({
      id: 'c1',
      author: 'ben',
      issueIid: 4,
      noteId: null,
      editedAt: null,
    });
    expect(toComment({ body: 'no id' })).toBeNull();
  });

  it('reads merge requests, their status and pipeline', () => {
    const mr = toMergeRequest({
      iid: 7,
      title: 'Fix login',
      merge_status: 'can_be_merged',
      detailed_merge_status: 'need_rebase',
      draft: true,
      head_pipeline: { status: 'failed' },
      author: { username: 'ben', name: 'Ben' },
    });
    expect(mr).toMatchObject({ iid: 7, mergeStatus: 'need_rebase', draft: true, pipelineStatus: 'failed', author: { username: 'ben', name: 'Ben' } });
    expect(toMergeRequest({ title: 'no iid' })).toBeNull();
  });

  it('reads the dashboard, empty or full', () => {
    expect(toDashboard({ binding: null, boards: [], gitlab_user: null, open_issues: [], merge_requests: [], active_users: [], cache: null })).toMatchObject({
      binding: null,
      user: null,
      openIssueCount: 0,
      openMrCount: 0,
      cache: null,
    });
    const full = toDashboard({
      boards: [{ label: 'Scrum', gitlab_host: 'https://g.example', issues_project: 'team/scrum' }],
      gitlab_user: { username: 'adam', name: 'Adam' },
      open_issues: [{ iid: 3, title: 'A', web_url: 'https://g.example/3', state: 'opened', paths: ['a.txt'], labels: ['Doing'], assignees: [{ username: 'ben' }] }],
      open_issue_count: 31,
      merge_requests: [{ iid: 1, title: 'MR' }],
      open_mr_count: 1,
      cache: { issue_count: 31, refreshed_at: '2026-12-10T09:00:00Z' },
    });
    expect(full.boards).toEqual([{ label: 'Scrum', host: 'https://g.example', issuesProject: 'team/scrum' }]);
    expect(full.openIssues[0]).toMatchObject({ iid: 3, labels: ['Doing'], assignees: [{ username: 'ben', name: 'ben' }] });
    expect(full.openIssueCount).toBe(31);
    expect(full.cache).toEqual({ issueCount: 31, refreshedAt: '2026-12-10T09:00:00Z' });
  });
});

describe('comment events', () => {
  const comment = (id: string, body = 'x'): Comment => ({ id, path: 'a.txt', author: 'ben', body, createdAt: '', editedAt: null, issueIid: null, noteId: null });

  it('reads pushed frames and ignores the rest', () => {
    expect(toCommentEvent({ type: 'comment_created', comment: { id: 'c9', body: 'Hi' } })).toMatchObject({ type: 'created', comment: { id: 'c9' } });
    expect(toCommentEvent({ type: 'comment_deleted', id: 'c9' })).toEqual({ type: 'deleted', id: 'c9' });
    expect(toCommentEvent({ type: 'comments_ready' })).toBeNull();
    expect(toCommentEvent({ type: 'comment_updated', comment: {} })).toBeNull();
  });

  it('adds a comment once, replaces an edit, drops a delete', () => {
    const list = [comment('a'), comment('b')];
    expect(applyCommentEvent(list, { type: 'created', comment: comment('c') }).map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(applyCommentEvent(list, { type: 'created', comment: comment('b', 'again') })).toHaveLength(2);
    expect(applyCommentEvent(list, { type: 'updated', comment: comment('a', 'new') })[0]?.body).toBe('new');
    expect(applyCommentEvent(list, { type: 'deleted', id: 'a' }).map((item) => item.id)).toEqual(['b']);
  });
});

describe('the board', () => {
  const board: Board = toBoard({
    board: { id: 5, name: 'Scrum' },
    lists: [
      { id: 2, list_type: 'label', label: { name: 'Doing' }, position: 1 },
      { id: 1, list_type: 'label', label: { name: 'To do' }, position: 0 },
      { id: 3, list_type: 'assignee', assignee: { username: 'cleo', name: 'Cleo' }, position: 2 },
      { id: 4, list_type: 'milestone', milestone: { title: 'v2' }, position: 3 },
    ],
    issues: [
      { iid: 1, title: 'Backlog thing', labels: [], assignees: [], days_since_comment: 1 },
      { iid: 2, title: 'In progress', labels: ['doing'], assignees: [{ username: 'cleo' }], days_since_comment: 4.2, days_in_lane: 2 },
      { iid: 3, title: 'Next', labels: ['To do', 'bug'], assignees: [] },
      { iid: 4, title: 'Bug only', labels: ['bug'], assignees: [] },
    ],
    busyness: { window_days: 10, hours_per_day: 8, capacity_hours: 80, users: [{ username: 'cleo', allocated_hours: 96, free_hours: 0, capacity_hours: 80, load_ratio: 1.2 }] },
  });

  it('fills lanes the way GitLab does', () => {
    const lanes = lanesOf(board);
    expect(lanes.map((lane) => [lane.kind, lane.name, lane.issues.map((issue) => issue.iid)])).toEqual([
      ['open', '', [1, 4]],
      ['label', 'To do', [3]],
      ['label', 'Doing', [2]],
      ['assignee', 'cleo', [2]],
      ['milestone', 'v2', []],
    ]);
    expect(lanes.at(-1)?.unfilled).toBe(true);
  });

  it('flags quiet cards and overbooked people', () => {
    expect(board.issues.filter(isStale).map((issue) => issue.iid)).toEqual([2]);
    expect(board.busyness.users[0]?.loadRatio).toBeCloseTo(1.2);
    expect(loadShare(96, 80)).toBeCloseTo(1.2);
    expect(loadShare(0, 0)).toBe(0);
    expect(board).toMatchObject({ id: 5, name: 'Scrum' });
  });
});
