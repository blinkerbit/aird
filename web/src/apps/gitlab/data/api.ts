// What the GitLab page asks the server (aird/plugins/gitlab/handlers.py), read
// defensively so a missing field never breaks a screen. Every call takes the
// Aird path it is about (a folder, or a file for comments); the server finds
// the nearest binding walking up from it and uses the owner's GitLab token.
import { gitlabRequest, type GitlabRequest } from './http';

export const DEFAULT_HOST = 'https://gitlab.com';
/** A comment or note: 1 to 8000 characters (aird/constants/input_limits.py). */
export const NOTE_MAX = 8000;
export const BOARD_IID_MAX = 10_000_000;
export const HOST_MAX = 256;
export const PROJECT_MAX = 512;
export const TOKEN_MAX = 16 * 1024;
/** Names sent in one folder-meta or cached-issues request (they go in the URL). */
export const NAMES_PER_REQUEST = 100;
/** Entries of one folder that get comment and ticket counts. */
export const NAMES_LIMIT = 500;
/** The board reads two things from GitLab per open issue, one after another. */
const BOARD_TIMEOUT_MS = 5 * 60_000;
/** Refreshing reads every open issue's notes and links, one after another. */
const REFRESH_TIMEOUT_MS = 10 * 60_000;

type Raw = Readonly<Record<string, unknown>>;

export function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as readonly unknown[]) : [];
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function int(value: unknown): number | null {
  const found = num(value);
  return found !== null && Number.isInteger(found) ? found : null;
}

function raw(value: unknown): Raw {
  return isRaw(value) ? value : {};
}

// ── Shapes ────────────────────────────────────────────────────────────────

/** A folder linked to GitLab projects; it applies to that folder and every folder inside without its own. */
export interface Binding {
  /** The folder it is set on ('' is the top). */
  readonly folder: string;
  readonly host: string;
  /** CI and merge requests. */
  readonly codeProject: string;
  /** Issues and the board (the code project when not set apart). */
  readonly issuesProject: string;
  readonly boardIid: number | null;
  /** Where this folder sits in the repository, for matching issue mentions to files. */
  readonly repoPrefix: string;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface Status {
  readonly isSelf: boolean;
  readonly canWrite: boolean;
  readonly owner: string;
  readonly path: string;
  readonly binding: Binding | null;
  readonly tokenConfigured: boolean;
}

export interface Comment {
  readonly id: string;
  readonly path: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
  readonly editedAt: string | null;
  /** The GitLab issue it belongs to, if any. */
  readonly issueIid: number | null;
  /** Set once it was posted to that issue ("promoted"). */
  readonly noteId: number | null;
}

export interface IssueHit {
  readonly iid: number;
  readonly title: string;
  readonly webUrl: string;
  readonly state: string;
  /** The paths the issue mentions that point at this entry. */
  readonly paths: readonly string[];
}

export interface GitlabUser {
  readonly username: string;
  readonly name: string;
  readonly webUrl: string;
}

export interface CachedIssue extends IssueHit {
  readonly assignees: readonly GitlabUser[];
  readonly labels: readonly string[];
}

export interface CacheMeta {
  readonly issueCount: number;
  readonly refreshedAt: string | null;
}

export interface Pipeline {
  readonly id: number;
  readonly iid: number | null;
  readonly status: string;
  readonly ref: string;
  readonly webUrl: string;
  readonly updatedAt: string;
}

export interface MergeRequest {
  readonly iid: number;
  readonly title: string;
  readonly description: string;
  readonly state: string;
  readonly webUrl: string;
  readonly author: GitlabUser | null;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly mergeStatus: string;
  readonly draft: boolean;
  readonly pipelineStatus: string;
  readonly updatedAt: string;
}

export interface Note {
  readonly id: number;
  readonly body: string;
  readonly author: GitlabUser | null;
  readonly createdAt: string;
  readonly system: boolean;
}

export interface AdminBoard {
  readonly label: string;
  readonly host: string;
  readonly issuesProject: string;
}

export interface Dashboard {
  readonly binding: Binding | null;
  readonly boards: readonly AdminBoard[];
  readonly user: GitlabUser | null;
  readonly openIssues: readonly CachedIssue[];
  readonly openIssueCount: number;
  readonly mergeRequests: readonly MergeRequest[];
  readonly openMrCount: number;
  readonly activeUsers: readonly GitlabUser[];
  readonly cache: CacheMeta | null;
}

export interface BoardIssue {
  readonly iid: number;
  readonly title: string;
  readonly webUrl: string;
  readonly assignees: readonly GitlabUser[];
  readonly labels: readonly string[];
  readonly daysInLane: number | null;
  readonly daysSinceComment: number | null;
}

export type ListKind = 'label' | 'assignee' | 'milestone' | 'other';

export interface BoardList {
  readonly id: string;
  readonly kind: ListKind;
  /** The label's, assignee's or milestone's name ('' for other kinds). */
  readonly name: string;
  readonly position: number;
}

export interface Load {
  readonly username: string;
  readonly allocatedHours: number;
  readonly freeHours: number;
  readonly capacityHours: number;
  readonly loadRatio: number;
}

export interface Busyness {
  readonly windowDays: number;
  readonly hoursPerDay: number;
  readonly capacityHours: number;
  readonly users: readonly Load[];
}

export interface Board {
  /** GitLab's board id (null when the project has no board yet). */
  readonly id: number | null;
  readonly name: string;
  readonly webUrl: string;
  readonly lists: readonly BoardList[];
  readonly issues: readonly BoardIssue[];
  readonly busyness: Busyness;
}

// ── Readers ───────────────────────────────────────────────────────────────

export function toBinding(value: unknown): Binding | null {
  if (!isRaw(value)) return null;
  const code = text(value['code_project']);
  if (!code) return null;
  return {
    folder: text(value['folder_rel_path']),
    host: text(value['gitlab_host']) || DEFAULT_HOST,
    codeProject: code,
    issuesProject: text(value['issues_project']) || code,
    boardIid: int(value['board_iid']),
    repoPrefix: text(value['repo_path_prefix']),
    updatedBy: text(value['updated_by']),
    updatedAt: text(value['updated_at']),
  };
}

export function toStatus(value: unknown): Status {
  const data = raw(value);
  return {
    isSelf: data['is_self'] !== false,
    canWrite: data['can_write'] === true,
    owner: text(data['owner_username']),
    path: text(data['path']),
    binding: toBinding(data['binding']),
    tokenConfigured: data['token_configured'] === true,
  };
}

export function toComment(value: unknown): Comment | null {
  if (!isRaw(value)) return null;
  const id = text(value['id']);
  if (!id) return null;
  return {
    id,
    path: text(value['file_rel_path']),
    author: text(value['author_username']),
    body: text(value['body']),
    createdAt: text(value['created_at']),
    editedAt: text(value['edited_at']) || null,
    issueIid: int(value['gitlab_issue_iid']),
    noteId: int(value['gitlab_note_id']),
  };
}

function toUser(value: unknown): GitlabUser | null {
  if (!isRaw(value)) return null;
  const username = text(value['username']);
  if (!username && !text(value['name'])) return null;
  return { username, name: text(value['name']) || username, webUrl: text(value['web_url']) };
}

function toUsers(value: unknown): readonly GitlabUser[] {
  return list(value)
    .map(toUser)
    .filter((user): user is GitlabUser => user !== null);
}

function labelNames(value: unknown): readonly string[] {
  return list(value)
    .map((label) => (isRaw(label) ? text(label['name']) : text(label)))
    .filter(Boolean);
}

export function toIssueHit(value: unknown): IssueHit | null {
  if (!isRaw(value)) return null;
  const iid = int(value['iid']);
  if (iid === null) return null;
  return {
    iid,
    title: text(value['title']),
    webUrl: text(value['web_url']),
    state: text(value['state']) || 'opened',
    paths: list(value['paths']).map(text).filter(Boolean),
  };
}

function toCachedIssue(value: unknown): CachedIssue | null {
  const hit = toIssueHit(value);
  if (!hit) return null;
  const data = raw(value);
  return { ...hit, assignees: toUsers(data['assignees']), labels: labelNames(data['labels']) };
}

function toCache(value: unknown): CacheMeta | null {
  if (!isRaw(value)) return null;
  return { issueCount: int(value['issue_count']) ?? 0, refreshedAt: text(value['refreshed_at']) || null };
}

function toPipeline(value: unknown): Pipeline | null {
  if (!isRaw(value)) return null;
  const id = int(value['id']);
  if (id === null) return null;
  return {
    id,
    iid: int(value['iid']),
    status: text(value['status']) || 'unknown',
    ref: text(value['ref']),
    webUrl: text(value['web_url']),
    updatedAt: text(value['updated_at']) || text(value['created_at']),
  };
}

export function toMergeRequest(value: unknown): MergeRequest | null {
  if (!isRaw(value)) return null;
  const iid = int(value['iid']);
  if (iid === null) return null;
  const title = text(value['title']);
  return {
    iid,
    title,
    description: text(value['description']),
    state: text(value['state']) || 'opened',
    webUrl: text(value['web_url']),
    author: toUser(value['author']),
    sourceBranch: text(value['source_branch']),
    targetBranch: text(value['target_branch']),
    mergeStatus: text(value['detailed_merge_status']) || text(value['merge_status']),
    draft: value['draft'] === true || value['work_in_progress'] === true,
    pipelineStatus: text(raw(value['head_pipeline'])['status']) || text(raw(value['pipeline'])['status']),
    updatedAt: text(value['updated_at']) || text(value['created_at']),
  };
}

function toMergeRequests(value: unknown): readonly MergeRequest[] {
  return list(value)
    .map(toMergeRequest)
    .filter((mr): mr is MergeRequest => mr !== null);
}

export function toNote(value: unknown): Note | null {
  if (!isRaw(value)) return null;
  const id = int(value['id']);
  if (id === null) return null;
  return {
    id,
    body: text(value['body']),
    author: toUser(value['author']),
    createdAt: text(value['created_at']),
    system: value['system'] === true,
  };
}

export function toDashboard(value: unknown): Dashboard {
  const data = raw(value);
  const openIssues = list(data['open_issues'])
    .map(toCachedIssue)
    .filter((issue): issue is CachedIssue => issue !== null);
  const mergeRequests = toMergeRequests(data['merge_requests']);
  return {
    binding: toBinding(data['binding']),
    boards: list(data['boards'])
      .filter(isRaw)
      .map((board) => ({ label: text(board['label']), host: text(board['gitlab_host']) || DEFAULT_HOST, issuesProject: text(board['issues_project']) }))
      .filter((board) => board.label !== '' || board.issuesProject !== ''),
    user: toUser(data['gitlab_user']),
    openIssues,
    openIssueCount: int(data['open_issue_count']) ?? openIssues.length,
    mergeRequests,
    openMrCount: int(data['open_mr_count']) ?? mergeRequests.length,
    activeUsers: toUsers(data['active_users']),
    cache: toCache(data['cache']),
  };
}

function toList(value: unknown, index: number): BoardList {
  const data = raw(value);
  const label = raw(data['label']);
  const assignee = toUser(data['assignee']);
  const milestone = raw(data['milestone']);
  const id = String(int(data['id']) ?? `list-${index}`);
  const position = int(data['position']) ?? index;
  if (text(label['name'])) return { id, kind: 'label', name: text(label['name']), position };
  if (assignee) return { id, kind: 'assignee', name: assignee.username || assignee.name, position };
  if (text(milestone['title'])) return { id, kind: 'milestone', name: text(milestone['title']), position };
  return { id, kind: 'other', name: text(data['list_type']), position };
}

function toLoad(value: unknown): Load | null {
  if (!isRaw(value)) return null;
  const username = text(value['username']);
  if (!username) return null;
  return {
    username,
    allocatedHours: num(value['allocated_hours']) ?? 0,
    freeHours: num(value['free_hours']) ?? 0,
    capacityHours: num(value['capacity_hours']) ?? 0,
    loadRatio: num(value['load_ratio']) ?? 0,
  };
}

export function toBoard(value: unknown): Board {
  const data = raw(value);
  const board = raw(data['board']);
  const busy = raw(data['busyness']);
  return {
    id: int(board['id']),
    name: text(board['name']),
    webUrl: text(board['web_url']),
    lists: list(data['lists'])
      .map(toList)
      .sort((a, b) => a.position - b.position),
    issues: list(data['issues'])
      .filter(isRaw)
      .flatMap((issue) => {
        const iid = int(issue['iid']);
        if (iid === null) return [];
        return [
          {
            iid,
            title: text(issue['title']),
            webUrl: text(issue['web_url']),
            assignees: toUsers(issue['assignees']),
            labels: labelNames(issue['labels']),
            daysInLane: num(issue['days_in_lane']),
            daysSinceComment: num(issue['days_since_comment']),
          },
        ];
      }),
    busyness: {
      windowDays: num(busy['window_days']) ?? 10,
      hoursPerDay: num(busy['hours_per_day']) ?? 8,
      capacityHours: num(busy['capacity_hours']) ?? 80,
      users: list(busy['users'])
        .map(toLoad)
        .filter((load): load is Load => load !== null),
    },
  };
}

// ── Calls ─────────────────────────────────────────────────────────────────

function get(route: string, query: GitlabRequest['query'], signal?: AbortSignal, timeoutMs?: number): Promise<unknown> {
  return gitlabRequest(route, { query, ...(signal ? { signal } : {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

/** The binding in effect here, whether the token is there, and what the person may do. */
export async function readStatus(path: string, signal?: AbortSignal): Promise<Status> {
  return toStatus(await get('status', { path }, signal));
}

export interface BindingFields {
  readonly gitlab_host: string;
  readonly code_project: string;
  readonly issues_project: string;
  readonly board_iid: string;
  readonly repo_path_prefix: string;
}

/** Link `path` (a folder) itself; folders inside it without their own link follow it. */
export async function saveBinding(path: string, fields: BindingFields): Promise<Binding> {
  const reply = await gitlabRequest('bindings', { method: 'PUT', query: { path }, json: fields });
  const binding = toBinding(raw(reply)['binding']);
  if (!binding) throw new Error('The server did not send the saved link back.');
  return binding;
}

/** Remove the link set on `path` itself (an inherited one stays: remove it where it is set). */
export async function removeBinding(path: string): Promise<void> {
  await gitlabRequest('bindings', { method: 'DELETE', query: { path } });
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

/** Comments on each entry of `folder` (a folder counts the comments inside it too). */
export async function readCommentCounts(folder: string, names: readonly string[], signal?: AbortSignal): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const part of chunks(names.slice(0, NAMES_LIMIT), NAMES_PER_REQUEST)) {
    const reply = raw(await get('folder-meta', { path: folder, name: part }, signal));
    for (const [name, count] of Object.entries(raw(reply['comment_counts']))) {
      const value = int(count);
      if (value !== null) counts[name] = value;
    }
  }
  return counts;
}

export interface IssuesByName {
  readonly byName: Readonly<Record<string, readonly IssueHit[]>>;
  readonly cache: CacheMeta | null;
}

/** Cached GitLab issues that mention each entry of `path`. Needs a binding and a token. */
export async function readIssuesFor(path: string, names: readonly string[], signal?: AbortSignal): Promise<IssuesByName> {
  const byName: Record<string, readonly IssueHit[]> = {};
  let cache: CacheMeta | null = null;
  for (const part of chunks(names.slice(0, NAMES_LIMIT), NAMES_PER_REQUEST)) {
    const reply = raw(await get('cached-issues', { path, name: part }, signal));
    cache = toCache(reply['cache']) ?? cache;
    for (const [name, hits] of Object.entries(raw(reply['issues_by_name']))) {
      const found = list(hits)
        .map(toIssueHit)
        .filter((hit): hit is IssueHit => hit !== null);
      if (found.length) byName[name] = found;
    }
  }
  return { byName, cache };
}

/** The newest pipeline of the code project, or null when it has none. */
export async function readLatestPipeline(path: string, signal?: AbortSignal): Promise<Pipeline | null> {
  const reply = raw(await get('pipelines', { path }, signal));
  return toPipeline(reply['latest']) ?? toPipeline(list(reply['pipelines'])[0]);
}

export interface Refreshed {
  readonly issueCount: number;
  readonly otherBoards: number;
}

/** Read the open issues again from GitLab (slow: every issue's notes and links). */
export async function refreshTickets(path: string): Promise<Refreshed> {
  const reply = raw(await gitlabRequest('refresh', { method: 'POST', query: { path }, timeoutMs: REFRESH_TIMEOUT_MS }));
  return { issueCount: int(raw(reply['primary'])['issue_count']) ?? 0, otherBoards: list(reply['boards']).length };
}

export async function readDashboard(path: string, signal?: AbortSignal): Promise<Dashboard> {
  return toDashboard(await get('dashboard', { path }, signal));
}

export async function readMergeRequests(path: string, signal?: AbortSignal): Promise<readonly MergeRequest[]> {
  return toMergeRequests(raw(await get('mrs', { path }, signal))['merge_requests']);
}

export interface MergeRequestDetail {
  readonly mr: MergeRequest;
  /** People's notes, oldest first (GitLab's own system notes left out). */
  readonly notes: readonly Note[];
}

export async function readMergeRequest(path: string, iid: number, signal?: AbortSignal): Promise<MergeRequestDetail> {
  const reply = raw(await get(`mrs/${iid}`, { path }, signal));
  const mr = toMergeRequest(reply['merge_request']);
  if (!mr) throw new Error('The server did not send the merge request.');
  const notes = list(reply['notes'])
    .map(toNote)
    .filter((note): note is Note => note !== null && !note.system);
  return { mr, notes };
}

export async function addMergeRequestNote(path: string, iid: number, body: string): Promise<Note | null> {
  const reply = raw(await gitlabRequest(`mrs/${iid}/notes`, { method: 'POST', query: { path }, json: { body } }));
  return toNote(reply['note']);
}

/** The board and who has room; the server reads every open issue's notes, so allow it time. */
export async function readBoard(path: string, signal?: AbortSignal): Promise<Board> {
  return toBoard(await get('board', { path }, signal, BOARD_TIMEOUT_MS));
}

export interface Comments {
  readonly comments: readonly Comment[];
  readonly canWrite: boolean;
}

export async function readComments(path: string, signal?: AbortSignal): Promise<Comments> {
  const reply = raw(await get('comments', { path }, signal));
  return {
    comments: list(reply['comments'])
      .map(toComment)
      .filter((comment): comment is Comment => comment !== null),
    canWrite: reply['can_write'] === true,
  };
}

function commentFrom(reply: unknown): Comment {
  const comment = toComment(raw(reply)['comment']);
  if (!comment) throw new Error('The server did not send the comment back.');
  return comment;
}

export async function addComment(path: string, body: string, issueIid: number | null): Promise<Comment> {
  return commentFrom(
    await gitlabRequest('comments', { method: 'POST', query: { path }, json: issueIid === null ? { body } : { body, gitlab_issue_iid: issueIid } }),
  );
}

/** Only the author may change the text. */
export async function editComment(id: string, body: string): Promise<Comment> {
  return commentFrom(await gitlabRequest(`comments/${encodeURIComponent(id)}`, { method: 'PATCH', json: { body } }));
}

export async function deleteComment(id: string): Promise<void> {
  await gitlabRequest(`comments/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Post the comment as a note on GitLab issue `iid` (as the token's GitLab user). */
export async function promoteComment(id: string, path: string, iid: number): Promise<Comment> {
  return commentFrom(await gitlabRequest(`comments/${encodeURIComponent(id)}/promote`, { method: 'POST', query: { path }, json: { gitlab_issue_iid: iid } }));
}

/** Keep the person's own GitLab token on the server (encrypted); a server-wide token, if any, still wins. */
export async function saveToken(path: string, token: string): Promise<void> {
  await gitlabRequest('token', { method: 'PUT', query: { path }, json: { token } });
}

export async function removeToken(path: string): Promise<void> {
  await gitlabRequest('token', { method: 'DELETE', query: { path } });
}
