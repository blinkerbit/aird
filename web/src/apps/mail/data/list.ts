// What the message list asks the server for: one JMAP Email/query per account
// (several for views across accounts), built from where Mail is, the search
// typed and the person's list settings.
import type { Comparator, QuerySpec } from '@engine';
import type { MessageKey } from '@contracts/ui';
import { t } from '@shell';
import type { MailTagDef, SavedSearch, SortChoice, SortLevel } from '../settings/defs';
import type { MailRoute } from '../state/route';
import type { CompileProblem, JmapFilter } from '../query/jmap';
import { andFilters, compileMailText } from '../query/jmap';
import type { MailAccount } from './accounts';
import type { MailboxSet } from './mailboxes';
import { mailboxName, mailboxPath } from './mailboxes';
import { ROW_PROPS } from './props';
import { KEYWORD } from './types';

export interface ListSettings {
  readonly conversations: boolean;
  readonly sort: SortChoice;
  readonly sortLevels: readonly SortLevel[];
  readonly sortEverywhere: boolean;
  readonly unreadFirst: boolean;
  readonly pinnedOnTop: boolean;
  readonly savedSearches: readonly SavedSearch[];
  readonly tags: readonly MailTagDef[];
}

export interface ListPart {
  readonly account: string;
  readonly spec: QuerySpec;
  /** The folder these rows are listed from (moves act from it). */
  readonly folder: string | null;
}

export interface ListPlan {
  /** One per account; more than one merges by date. */
  readonly parts: readonly ListPart[];
  /** Rows sorted newest first by date (so date groups make sense). */
  readonly byDate: boolean;
  readonly title: string;
  /** Search terms the server can't use. */
  readonly problems: readonly CompileProblem[];
  /** The plan shows search results. */
  readonly searching: boolean;
  /** Extra filters for the "Pinned" and "Unread" sections above the rest. */
  readonly sections: readonly ('pinned' | 'unread')[];
  /** The folder's role, if it is one (sent and drafts show recipients). */
  readonly role: string | null;
  /** The account the plan lists from (the first part's). */
  readonly account: string | null;
}

const DATE_DESC: Comparator = { property: 'receivedAt', isAscending: false };

export function comparators(choice: SortChoice, levels: readonly SortLevel[]): Comparator[] {
  switch (choice) {
    case 'oldest':
      return [{ property: 'receivedAt', isAscending: true }];
    case 'unread':
      return [{ property: 'hasKeyword', keyword: KEYWORD.seen, isAscending: true }, DATE_DESC];
    case 'starred':
      return [{ property: 'hasKeyword', keyword: KEYWORD.flagged, isAscending: false }, DATE_DESC];
    case 'sender':
      return [{ property: 'from', isAscending: true }, DATE_DESC];
    case 'subject':
      return [{ property: 'subject', isAscending: true }, DATE_DESC];
    case 'size':
      return [{ property: 'size', isAscending: false }, DATE_DESC];
    case 'custom': {
      const picked = levels.slice(0, 3).map((level) => ({ property: level.property, isAscending: level.isAscending, ...(level.keyword ? { keyword: level.keyword } : {}) }));
      return picked.length ? picked : [DATE_DESC];
    }
    default:
      return [DATE_DESC];
  }
}

const isDateSort = (sort: readonly Comparator[]) => sort[0]?.property === 'receivedAt' && sort[0].isAscending === false;

/** Find a folder from what was typed after in: (id, role, name or path). */
export function mailboxResolver(set: MailboxSet): (name: string) => string | null {
  return (name) => {
    const wanted = name.trim().toLowerCase();
    if (set.byId.has(name)) return name;
    const role = set.byRole.get(wanted === 'spam' ? 'junk' : wanted);
    if (role) return role.id;
    for (const mailbox of set.list) {
      const path = mailboxPath(mailbox, set.byId).toLowerCase();
      if (path === wanted || mailboxName(mailbox).toLowerCase() === wanted || (mailbox.name ?? '').toLowerCase() === wanted) return mailbox.id;
    }
    return null;
  };
}

/** The keyword for a tag typed by name: a defined tag's keyword, else the name as a keyword. */
export function tagResolver(tags: readonly MailTagDef[]): (name: string) => string {
  return (name) => {
    const wanted = name.toLowerCase();
    const found = tags.find((tag) => tag.name.toLowerCase() === wanted || tag.keyword.toLowerCase() === wanted);
    return found?.keyword ?? name.replace(/[^A-Za-z0-9_.-]/g, '_');
  };
}

interface Where {
  readonly account: MailAccount;
  readonly set: MailboxSet;
}

function spec(account: string, filter: JmapFilter | null, sort: readonly Comparator[], conversations: boolean): QuerySpec {
  return {
    source: 'jmap',
    account,
    type: 'Email',
    ...(filter ? { filter } : {}),
    sort,
    args: { collapseThreads: conversations },
    properties: ROW_PROPS,
    pageSize: 60,
  };
}

const roleFilter = (set: MailboxSet, role: string): JmapFilter | null => {
  const box = set.byRole.get(role);
  return box ? { inMailbox: box.id } : null;
};

/** Search scope: everything except junk and trash, everything, or the open folder. */
function scopeFilter(route: MailRoute, set: MailboxSet, folder: string | null): JmapFilter | null {
  if (route.scope === 'folder' && folder) return { inMailbox: folder };
  if (route.scope === 'everything') return null;
  const skip = ['junk', 'trash'].map((role) => set.byRole.get(role)?.id).filter((id): id is string => !!id);
  return skip.length ? { inMailboxOtherThan: skip } : null;
}

interface Base {
  readonly filter: JmapFilter | null;
  readonly folder: string | null;
  readonly title: string;
  readonly role: string | null;
}

function combinedBase(kind: string, set: MailboxSet): Base | null {
  switch (kind) {
    case 'unread':
      return { filter: andFilters(scopeFilter({ scope: 'mail' } as MailRoute, set, null), { notKeyword: KEYWORD.seen }), folder: null, title: t('mail.view.unread'), role: null };
    case 'starred':
      return { filter: { hasKeyword: KEYWORD.flagged }, folder: null, title: t('mail.view.starred'), role: null };
    case 'all':
      return { filter: scopeFilter({ scope: 'mail' } as MailRoute, set, null), folder: null, title: t('mail.view.all'), role: null };
    default: {
      const role = kind === 'inboxes' ? 'inbox' : kind;
      const filter = roleFilter(set, role);
      if (!filter) return null;
      return { filter, folder: set.byRole.get(role)?.id ?? null, title: t(`mail.view.${kind}` as MessageKey), role };
    }
  }
}

function folderBase(route: MailRoute, set: MailboxSet): Base {
  const box = route.box ? set.byId.get(route.box) : set.byRole.get('inbox');
  const id = box?.id ?? route.box;
  return { filter: id ? { inMailbox: id } : null, folder: id ?? null, title: box ? mailboxName(box) : t('mail.role.inbox'), role: box?.role ?? null };
}

function viewBase(route: MailRoute, set: MailboxSet, settings: ListSettings): Base | null {
  const view = route.view ?? '';
  if (view.startsWith('tag:')) {
    const keyword = view.slice(4);
    const tag = settings.tags.find((item) => item.keyword === keyword);
    return { filter: { hasKeyword: keyword }, folder: null, title: tag?.name ?? keyword, role: null };
  }
  if (view.startsWith('saved:') || view.startsWith('tab:')) {
    const saved = settings.savedSearches.find((item) => item.id === view.slice(view.indexOf(':') + 1));
    if (!saved) return null;
    const compiled = compileMailText(saved.query, { mailbox: mailboxResolver(set), tag: tagResolver(settings.tags) });
    const inbox = view.startsWith('tab:') ? roleFilter(set, 'inbox') : null;
    return { filter: andFilters(inbox, compiled.filter), folder: inbox ? (set.byRole.get('inbox')?.id ?? null) : null, title: saved.name, role: null };
  }
  return null;
}

/** The accounts a list shows: all of them for a combined view, else the route's (or the primary) one. */
function chosenAccounts(route: MailRoute, accounts: readonly MailAccount[], combined: boolean): readonly MailAccount[] {
  if (combined) return accounts;
  const wanted = route.account ?? accounts.find((item) => item.isPrimary)?.id ?? accounts[0]?.id;
  return accounts.filter((account) => account.id === wanted);
}

/** What planning each account's part needs. */
interface Planning {
  readonly route: MailRoute;
  readonly settings: ListSettings;
  /** The combined view across accounts ('inboxes', 'unread', …), if it is one. */
  readonly combined: string | null;
  readonly searching: boolean;
}

/** What one account's part lists before any search: a combined view, a tag or saved search, or a folder. */
function baseOf(planning: Planning, set: MailboxSet): Base | null {
  if (planning.combined) return combinedBase(planning.combined, set);
  return viewBase(planning.route, set, planning.settings) ?? folderBase(planning.route, set);
}

/** A part's filter: its base, narrowed by the search when there is one; and the search terms the server can't use. */
function partFilter(planning: Planning, set: MailboxSet, base: Base): { filter: JmapFilter | null; problems: readonly CompileProblem[] } {
  const { route, settings } = planning;
  if (!planning.searching) return { filter: base.filter, problems: [] };
  const compiled = compileMailText(route.q, { mailbox: mailboxResolver(set), tag: tagResolver(settings.tags) });
  // A view (a combined one too), or a search of this folder only, is searched
  // as it is; other searches look through the whole search scope.
  const within = route.scope === 'folder' || route.view ? base.filter : scopeFilter(route, set, base.folder);
  return { filter: andFilters(within, compiled.filter), problems: compiled.problems };
}

/** Search results come newest first; a list uses the sort setting where it applies (the inbox, or everywhere). */
function partSort(planning: Planning, base: Base): Comparator[] {
  const { settings } = planning;
  const everywhere = settings.sortEverywhere || base.role === 'inbox';
  return planning.searching || !everywhere ? [DATE_DESC] : comparators(settings.sort, settings.sortLevels);
}

interface PlannedPart {
  readonly part: ListPart;
  readonly base: Base;
  readonly byDate: boolean;
  readonly problems: readonly CompileProblem[];
}

/** One account's query, or null when it has nothing to list for the route. */
function planPart(planning: Planning, { account, set }: Where): PlannedPart | null {
  const base = baseOf(planning, set);
  if (!base) return null;
  const { route, settings, searching } = planning;
  const { filter, problems } = partFilter(planning, set, base);
  const sort = partSort(planning, base);
  // Search results (but for a search of this folder only) come from many
  // folders: there is no one folder to move them out of.
  const folder = searching && route.scope !== 'folder' ? null : base.folder;
  return { part: { account: account.id, spec: spec(account.id, filter, sort, settings.conversations), folder }, base, byDate: isDateSort(sort), problems };
}

/** The "Pinned" and "Unread" sections, above the rest of one inbox (not of search results). */
function sectionsOf(settings: ListSettings, searching: boolean, parts: number, role: string | null): ('pinned' | 'unread')[] {
  const sections: ('pinned' | 'unread')[] = [];
  if (searching || parts !== 1 || role !== 'inbox') return sections;
  if (settings.pinnedOnTop) sections.push('pinned');
  if (settings.unreadFirst) sections.push('unread');
  return sections;
}

/** The list for a route, or null until the folders it needs are known. */
export function planList(route: MailRoute, accounts: readonly MailAccount[], sets: ReadonlyMap<string, MailboxSet>, settings: ListSettings): ListPlan | null {
  const combined = route.view?.startsWith('all:') ? route.view.slice(4) : null;
  const chosen = chosenAccounts(route, accounts, !!combined);
  const places: Where[] = chosen.flatMap((account) => {
    const set = sets.get(account.id);
    return set && set.status !== 'loading' ? [{ account, set }] : [];
  });
  // A combined view waits for the folders of every account.
  if (!places.length || (combined && places.length < chosen.length)) return null;
  const planning: Planning = { route, settings, combined, searching: route.q.trim() !== '' };
  const planned = places.map((place) => planPart(planning, place)).filter((item): item is PlannedPart => item !== null);
  const last = planned.at(-1);
  if (!last) return null;
  const parts = planned.map((item) => item.part);
  // Each account's search has the same problems: the first ones found are shown.
  const problems = [...(planned.find((item) => item.problems.length)?.problems ?? [])];
  // Title and role come from the last part (the same view in every account).
  const { title, role } = last.base;
  const { searching } = planning;
  return { parts, byDate: last.byDate || parts.length > 1, title, problems, searching, sections: sectionsOf(settings, searching, parts.length, role), role, account: parts[0]?.account ?? null };
}

/**
 * The same query narrowed to one section ('pinned' or 'unread'), or with both
 * taken out ('rest'). With conversations on, a conversation is pinned when any
 * of its messages is, and unread while any of them is.
 */
export function sectionSpec(base: QuerySpec, section: 'pinned' | 'unread' | 'rest', sections: readonly ('pinned' | 'unread')[]): QuerySpec {
  const threads = base.args?.collapseThreads === true;
  const pinnedIs: JmapFilter = threads ? { someInThreadHaveKeyword: KEYWORD.pinned } : { hasKeyword: KEYWORD.pinned };
  const pinnedNot: JmapFilter = threads ? { noneInThreadHaveKeyword: KEYWORD.pinned } : { notKeyword: KEYWORD.pinned };
  const readAll: JmapFilter = threads ? { allInThreadHaveKeyword: KEYWORD.seen } : { hasKeyword: KEYWORD.seen };
  const unreadAny: JmapFilter = { operator: 'NOT', conditions: [readAll] };
  const parts: JmapFilter[] = [];
  const pinned = sections.includes('pinned');
  if (section === 'pinned') parts.push(pinnedIs);
  if (section === 'unread') parts.push(unreadAny, ...(pinned ? [pinnedNot] : []));
  if (section === 'rest') {
    if (pinned) parts.push(pinnedNot);
    if (sections.includes('unread')) parts.push(readAll);
  }
  return { ...base, filter: andFilters((base.filter as JmapFilter | undefined) ?? null, ...parts) ?? undefined };
}
