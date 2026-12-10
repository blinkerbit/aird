// Checking what people type into the link form, and small formatting rules
// the screens share. No words here: validation answers keys, which the screen
// translates.
import { BOARD_IID_MAX, DEFAULT_HOST, HOST_MAX, PROJECT_MAX, type Binding, type BindingFields } from './api';
import { trimEndSlashes, trimSlashes } from './paths';

/** A link out to GitLab: only http(s), so a crafted web_url can never run script. */
export function safeUrl(url: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/** gitlab.com, or git.example.org:8443/gitlab: the host as people say it. */
export function hostLabel(host: string): string {
  return trimEndSlashes(host.replace(/^https?:\/\//i, '')) || 'gitlab.com';
}

/** The project's page on GitLab. */
export function projectUrl(host: string, project: string): string | null {
  const base = safeUrl(host || DEFAULT_HOST);
  if (!base || !project) return null;
  return `${trimEndSlashes(base)}/${project.split('/').map(encodeURIComponent).join('/')}`;
}

/** Where GitLab makes personal access tokens, with the name and scope filled in. */
export function tokenPageUrl(host: string): string | null {
  const base = safeUrl(host || DEFAULT_HOST);
  if (!base) return null;
  return `${trimEndSlashes(base)}/-/user_settings/personal_access_tokens?name=Aird&scopes=api`;
}

/** A comment as GitLab shows it once promoted, when its issue's page is known. */
export function noteUrl(issueUrl: string, noteId: number): string | null {
  const safe = safeUrl(issueUrl);
  return safe ? `${safe.split('#')[0] ?? safe}#note_${noteId}` : null;
}

export type Tone = 'success' | 'error' | 'running' | 'neutral';

/** The colour family of a pipeline status, as GitLab colours them. */
export function ciTone(status: string): Tone {
  const value = status.toLowerCase();
  if (value === 'success' || value === 'passed') return 'success';
  if (value === 'failed' || value === 'canceled' || value === 'cancelled') return 'error';
  if (['running', 'pending', 'created', 'preparing', 'waiting_for_resource', 'scheduled', 'manual'].includes(value)) return 'running';
  return 'neutral';
}

// ── The link form ─────────────────────────────────────────────────────────

export interface BindingDraft {
  host: string;
  codeProject: string;
  issuesProject: string;
  boardIid: string;
  repoPrefix: string;
}

export type DraftField = keyof BindingDraft;

/** An i18n key under gitlab.link.error.* for each field that is wrong. */
export type DraftErrors = Partial<Record<DraftField, string>>;

export function draftOf(binding: Binding | null): BindingDraft {
  return {
    host: binding?.host ?? DEFAULT_HOST,
    codeProject: binding?.codeProject ?? '',
    issuesProject: binding && binding.issuesProject !== binding.codeProject ? binding.issuesProject : '',
    boardIid: binding?.boardIid ? String(binding.boardIid) : '',
    repoPrefix: binding?.repoPrefix ?? '',
  };
}

/**
 * A GitLab project as typed or pasted: group/app, a project's web address
 * (https://gitlab.com/group/app/-/tree/main), a clone address
 * (git@gitlab.com:group/app.git) or a numeric project id. Answers group/app.
 */
export function projectFromInput(raw: string): string {
  let value = raw.trim();
  const ssh = /^[\w.-]+@[\w.-]+:(.+)$/.exec(value);
  if (ssh?.[1]) value = ssh[1];
  else if (/^https?:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      return value;
    }
  }
  value = value.split('/-/')[0] ?? value;
  return trimSlashes(value).replace(/\.git$/i, '');
}

const PROJECT_PATH = /^[\w.-]+(?:\/[\w.-]+)*$/u;

function projectError(project: string): string | null {
  if (project.length > PROJECT_MAX) return 'projectLong';
  if (!PROJECT_PATH.test(project) || project.split('/').some((part) => part === '.' || part === '..')) return 'projectShape';
  return null;
}

/**
 * The host with https:// added when no scheme was typed, as the server does.
 * Only scheme:// counts as one: gitlab.example.org:8443 and localhost:8080 are
 * a host and a port.
 */
export function normalHost(raw: string): string {
  const value = trimEndSlashes(raw.trim());
  if (!value) return DEFAULT_HOST;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
}

function hostError(host: string): string | null {
  if (host.length > HOST_MAX) return 'hostLong';
  let parsed: URL;
  try {
    parsed = new URL(host);
  } catch {
    return 'hostShape';
  }
  // The server sends the token to this host: never in the clear.
  if (parsed.protocol !== 'https:') return 'hostHttps';
  if (parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname) return 'hostShape';
  return null;
}

function boardError(raw: string): string | null {
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) return 'boardNumber';
  const value = Number(raw);
  return value >= 1 && value <= BOARD_IID_MAX ? null : 'boardRange';
}

function prefixError(prefix: string): string | null {
  if (prefix.length > PROJECT_MAX) return 'prefixLong';
  return prefix.split('/').some((part) => part === '..') ? 'prefixShape' : null;
}

export interface CheckedDraft {
  readonly fields: BindingFields;
  readonly errors: DraftErrors;
}

/** What the form would send, and what is wrong with it (empty when it may be saved). */
export function checkDraft(draft: BindingDraft): CheckedDraft {
  const host = normalHost(draft.host);
  const code = projectFromInput(draft.codeProject);
  const issues = projectFromInput(draft.issuesProject);
  const board = draft.boardIid.trim();
  const prefix = trimSlashes(draft.repoPrefix.trim());
  const errors: DraftErrors = {};
  const set = (field: DraftField, error: string | null) => {
    if (error) errors[field] = error;
  };
  set('host', hostError(host));
  set('codeProject', code ? projectError(code) : 'codeRequired');
  set('issuesProject', issues ? projectError(issues) : null);
  set('boardIid', boardError(board));
  set('repoPrefix', prefixError(prefix));
  return {
    fields: { gitlab_host: host, code_project: code, issues_project: issues || code, board_iid: board, repo_path_prefix: prefix },
    errors,
  };
}

/** Which field a server refusal is about (handlers.py _binding_fields_from_body). */
export function fieldOfServerError(message: string): DraftField | null {
  if (/code_project/i.test(message)) return 'codeProject';
  if (/board_iid/i.test(message)) return 'boardIid';
  if (/host or project path/i.test(message)) return 'codeProject';
  return null;
}

// ── Time ──────────────────────────────────────────────────────────────────

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Milliseconds since 1970 for an ISO time, or null. */
export function timeOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : at;
}

/** "5 minutes ago", "yesterday", "in 2 hours", in the person's language; '' when unknown. */
export function relativeTime(iso: string | null | undefined, now: number, locale: string): string {
  const at = timeOf(iso);
  if (at === null) return '';
  const diff = at - now;
  const size = Math.abs(diff);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (size < MINUTE) return format.format(0, 'second');
  if (size < HOUR) return format.format(Math.round(diff / MINUTE), 'minute');
  if (size < DAY) return format.format(Math.round(diff / HOUR), 'hour');
  if (size < 30 * DAY) return format.format(Math.round(diff / DAY), 'day');
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(at);
}

/** The full date and time, for a tooltip. */
export function fullTime(iso: string | null | undefined, locale: string): string {
  const at = timeOf(iso);
  return at === null ? '' : new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(at);
}

/** One decimal, in the person's language: 2.5 */
export function oneDecimal(value: number, locale: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1, minimumFractionDigits: 0 }).format(value);
}
