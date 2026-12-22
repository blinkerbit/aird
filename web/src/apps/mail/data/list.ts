// What the message list asks the server for: one JMAP Email/query per account
// (several for views across accounts), built from where Mail is, the search
// typed and the person's list settings. Sections above the rest of a list
// (back from snooze, pinned, unread, the Inbox's kinds of mail) are the same
// query narrowed by a filter each, so the server sorts and counts them.
import { signal } from '@preact/signals';
import { getEngine, type Comparator, type QuerySpec } from '@engine';
import type { MessageKey } from '@contracts/ui';
import { t } from '@shell';
import type { MailTagDef, SavedSearch, SortChoice, SortLevel } from '../settings/defs';
import type { MailRoute } from '../state/route';
import type { CompileProblem, JmapFilter, MailQueryContext } from '../query/jmap';
import { andFilters, compileMailText, mentionsFolder, namesFolder } from '../query/jmap';
import type { MailAccount } from './accounts';
import { identitiesByAccount } from './identities';
import type { MailboxSet } from './mailboxes';
import { mailboxName, mailboxPath } from './mailboxes';
import { ROW_PROPS } from './props';
import { autoKeyOf, autoKeyword, KEYWORD } from './types';

export interface ListSettings {
  readonly conversations: boolean;
  readonly sort: SortChoice;
  readonly sortLevels: readonly SortLevel[];
  readonly sortEverywhere: boolean;
  readonly unreadFirst: boolean;
  readonly pinnedOnTop: boolean;
  readonly savedSearches: readonly SavedSearch[];
  readonly tags: readonly MailTagDef[];
  /** The Inbox in sections by kind of mail (People, Bills & receipts, …). */
  readonly inboxSections?: boolean;
  /** The Inbox in tabs: Primary, then the saved searches marked as tabs. */
  readonly inboxTabs?: boolean;
  /** Addresses of people the person knows (contacts, people written to), lower case: the People section. */
  readonly people?: readonly string[];
}

export interface ListPart {
  readonly account: string;
  readonly spec: QuerySpec;
  /** The folder these rows are listed from (moves act from it). */
  readonly folder: string | null;
}

/** The Inbox's kinds of mail, in the order a message is sorted into them (the rest are Updates). */
export const CATEGORIES = ['invitations', 'people', 'bills', 'newsletters'] as const;
export type Category = (typeof CATEGORIES)[number];

/** Sections above the rest of a list, in order. */
export type ExtraSection = 'snoozed' | 'pinned' | 'unread' | Category;
export type Section = ExtraSection | 'rest';

export const isCategory = (section: string | null | undefined): section is Category => (CATEGORIES as readonly string[]).includes(section ?? '');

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
  /** Sections above the rest (each the same query narrowed by its filter). */
  readonly sections: readonly ExtraSection[];
  /** The folder's role, if it is one (sent and drafts show recipients). */
  readonly role: string | null;
  /** The account the plan lists from (the first part's). */
  readonly account: string | null;
  /** Known people's addresses for the People section (empty without it). */
  readonly people: readonly string[];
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
    if (found) return found.keyword;
    // tag:newsletter, tag:✦invite: an automatic tag, when no tag of yours has that name.
    const auto = autoKeyOf(`$aird-${wanted.replace(/^✦\s*/, '')}`);
    return auto ? autoKeyword(auto) : name.replace(/[^A-Za-z0-9_.-]/g, '_');
  };
}

/**
 * The server refused is:mentioned's header condition this session (Stalwart
 * may not search a header it doesn't index): it uses the keyword Aird's
 * server sets on mail that mentions you instead (ListPane sets this).
 */
export const mentionsByKeyword = signal(false);

/** My own addresses (my mailbox's identities), for is:mentioned: shared mailboxes' addresses are not me. */
export function mentionAddresses(): string[] {
  let primary = '';
  try {
    primary = getEngine().session.value?.primaryAccounts['urn:ietf:params:jmap:mail'] ?? '';
  } catch {
    return [];
  }
  return (identitiesByAccount.value.get(primary) ?? []).map((identity) => (identity.email ?? '').toLowerCase()).filter(Boolean);
}

/** The search asks for mail that @mentions me. */
export const asksMentions = (text: string): boolean => /(?:^|[\s(])-?is:(?:mentioned|mentionsme|mentions|mention)(?=$|[\s)])/i.test(text);

/** What compiling a search needs in one account: its folders by name, the tags, and who I am for is:mentioned. */
export function queryContext(set: MailboxSet, tags: readonly MailTagDef[]): MailQueryContext {
  return { mailbox: mailboxResolver(set), tag: tagResolver(tags), tagKeywords: tags.map((tag) => tag.keyword), me: mentionAddresses, mentionsByKeyword: mentionsByKeyword.value };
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

/** The saved searches shown as Inbox tabs, when tabs are on (sections win when both are). */
export function inboxTabs(settings: ListSettings): readonly SavedSearch[] {
  return settings.inboxTabs && !settings.inboxSections ? settings.savedSearches.filter((saved) => saved.tab) : [];
}

function compileSaved(saved: SavedSearch, set: MailboxSet, settings: ListSettings): JmapFilter | null {
  return compileMailText(saved.query, queryContext(set, settings.tags)).filter;
}

/** Primary: the Inbox without what the other tabs show. */
function primaryFilter(set: MailboxSet, settings: ListSettings): JmapFilter | null {
  const others = inboxTabs(settings)
    .map((saved) => compileSaved(saved, set, settings))
    .filter((filter): filter is JmapFilter => !!filter);
  return others.length ? { operator: 'NOT', conditions: others } : null;
}

function folderBase(route: MailRoute, set: MailboxSet, settings: ListSettings): Base {
  const box = route.box ? set.byId.get(route.box) : set.byRole.get('inbox');
  const id = box?.id ?? route.box;
  // The Inbox with tabs lists Primary: what no other tab shows.
  const primary = box?.role === 'inbox' ? primaryFilter(set, settings) : null;
  const filter = id ? andFilters({ inMailbox: id }, primary) : null;
  return { filter, folder: id ?? null, title: box ? mailboxName(box) : t('mail.role.inbox'), role: box?.role ?? null };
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
    const compiled = compileSaved(saved, set, settings);
    const inbox = view.startsWith('tab:') ? roleFilter(set, 'inbox') : null;
    // A saved search looks where it was saved to: all mail but Junk and Trash, or everything (an in: in it says itself).
    const within = inbox ?? (namesFolder(saved.query) ? null : scopeFilter({ scope: saved.scope ?? 'mail' } as MailRoute, set, null));
    return { filter: andFilters(within, compiled), folder: inbox ? (set.byRole.get('inbox')?.id ?? null) : null, title: saved.name, role: null };
  }
  return null;
}

/**
 * The accounts a list shows: all of them for a combined view, else the route's
 * (or the primary) one. A search of mail or of everything looks in every
 * account (own, shared and group mailboxes), the route's first.
 */
function chosenAccounts(route: MailRoute, accounts: readonly MailAccount[], combined: boolean, everywhere: boolean): readonly MailAccount[] {
  if (combined) return accounts;
  const wanted = route.account ?? accounts.find((item) => item.isPrimary)?.id ?? accounts[0]?.id;
  const own = accounts.filter((account) => account.id === wanted);
  return everywhere && own.length ? [...own, ...accounts.filter((account) => account.id !== wanted)] : own;
}

/** A search that looks through every account: one of mail or everything, not of one folder or within a view. */
const searchesEverywhere = (route: MailRoute): boolean => route.q.trim() !== '' && !route.view && route.scope !== 'folder';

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
  return viewBase(planning.route, set, planning.settings) ?? folderBase(planning.route, set, planning.settings);
}

/** A part's filter: its base, narrowed by the search when there is one; and the search terms the server can't use. */
function partFilter(planning: Planning, set: MailboxSet, base: Base): { filter: JmapFilter | null; problems: readonly CompileProblem[] } {
  const { route, settings } = planning;
  if (!planning.searching) return { filter: base.filter, problems: [] };
  const compiled = compileMailText(route.q, queryContext(set, settings.tags));
  // A view (a combined one too), or a search of this folder only, is searched
  // as it is; other searches look through the whole search scope, unless the
  // search names a folder itself (in:trash looks in Trash).
  let within: JmapFilter | null;
  if (route.scope === 'folder' || route.view) within = base.filter;
  else within = mentionsFolder(compiled.node, compiled.problems) ? null : scopeFilter(route, set, base.folder);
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

/** Most known people the People section asks about (a filter with more gets heavy). */
export const MAX_PEOPLE = 200;

/**
 * The sections above the rest of a list: mail back from snooze (Inbox), pinned
 * mail (every list, when pinned goes on top), then either the Inbox's kinds of
 * mail or its unread mail.
 */
export function sectionsOf(settings: ListSettings, searching: boolean, role: string | null): ExtraSection[] {
  // Search results keep pinned mail on top too, but nothing else.
  const inbox = role === 'inbox' && !searching;
  const sections: ExtraSection[] = [];
  if (inbox) sections.push('snoozed');
  if (settings.pinnedOnTop) sections.push('pinned');
  if (inbox && settings.inboxSections) sections.push(...CATEGORIES.filter((kind) => kind !== 'people' || (settings.people?.length ?? 0) > 0));
  else if (inbox && settings.unreadFirst) sections.push('unread');
  return sections;
}

/** The list for a route, or null until the folders it needs are known. */
export function planList(route: MailRoute, accounts: readonly MailAccount[], sets: ReadonlyMap<string, MailboxSet>, settings: ListSettings): ListPlan | null {
  const combined = route.view?.startsWith('all:') ? route.view.slice(4) : null;
  const everywhere = searchesEverywhere(route);
  const chosen = chosenAccounts(route, accounts, !!combined, everywhere);
  const places: Where[] = chosen.flatMap((account) => {
    const set = sets.get(account.id);
    return set && set.status !== 'loading' ? [{ account, set }] : [];
  });
  // A combined view, or a search of every account, waits for the folders of each.
  if (!places.length || ((combined || everywhere) && places.length < chosen.length)) return null;
  const planning: Planning = { route, settings, combined, searching: route.q.trim() !== '' };
  const all = places.map((place) => planPart(planning, place)).filter((item): item is PlannedPart => item !== null);
  // A search of every account that names a folder looks only where there is one.
  const found = everywhere ? all.filter((item) => !item.problems.some((problem) => problem.reason === 'unknownFolder')) : all;
  const planned = found.length ? found : all.slice(0, 1);
  const last = planned.at(-1);
  if (!last) return null;
  const parts = planned.map((item) => item.part);
  // Each account's search has the same problems: the first ones found are shown.
  const problems = [...(planned.find((item) => item.problems.length)?.problems ?? [])];
  // Title and role come from the last part (the same view in every account);
  // a search of every account is just search results.
  const { title, role } = everywhere ? { title: t('mail.search.results'), role: null } : last.base;
  const { searching } = planning;
  const sections = sectionsOf(settings, searching, role);
  const people = sections.includes('people') ? (settings.people ?? []).slice(0, MAX_PEOPLE) : [];
  return { parts, byDate: last.byDate || parts.length > 1, title, problems, searching, sections, role, account: parts[0]?.account ?? null, people };
}

// -- Section filters ------------------------------------------------------------

const NEWSLETTER: JmapFilter = {
  operator: 'OR',
  conditions: [{ header: ['List-Id'] }, { header: ['List-Unsubscribe'] }, { hasKeyword: '$canunsubscribe' }],
};

const INVITATION: JmapFilter = {
  operator: 'OR',
  conditions: [{ subject: 'invitation' }, { header: ['Content-Class', 'calendarmessage'] }, { header: ['Sender', 'calendar-notification'] }],
};

/** Words bills, receipts and order notices put in their subjects. */
export const BILL_WORDS = ['receipt', 'invoice', 'bill', 'payment', 'statement', 'order', 'transaction', 'purchase', 'refund', 'paid'] as const;

const BILL: JmapFilter = { operator: 'OR', conditions: BILL_WORDS.map((word) => ({ subject: word })) };

const not = (filter: JmapFilter): JmapFilter => ({ operator: 'NOT', conditions: [filter] });

/** Mail from someone the person knows, not sent through a mailing list. */
function peopleFilter(people: readonly string[]): JmapFilter {
  const from: JmapFilter = people.length === 1 ? { from: people[0] } : { operator: 'OR', conditions: people.map((address) => ({ from: address })) };
  return andFilters(from, not(NEWSLETTER)) ?? from;
}

/** What puts a message (or, with conversations, a conversation) in a section, and what keeps it out. */
function sectionFilters(section: ExtraSection, threads: boolean, people: readonly string[]): { is: JmapFilter; isNot: JmapFilter } {
  const keyword = (word: string) =>
    threads ? { is: { someInThreadHaveKeyword: word }, isNot: { noneInThreadHaveKeyword: word } } : { is: { hasKeyword: word }, isNot: { notKeyword: word } };
  switch (section) {
    case 'snoozed':
      return keyword(KEYWORD.wasSnoozed);
    case 'pinned':
      return keyword(KEYWORD.pinned);
    case 'unread': {
      // A conversation is unread while any of its messages is.
      const readAll: JmapFilter = threads ? { allInThreadHaveKeyword: KEYWORD.seen } : { hasKeyword: KEYWORD.seen };
      return { is: not(readAll), isNot: readAll };
    }
    case 'invitations':
      return { is: INVITATION, isNot: not(INVITATION) };
    case 'people': {
      const filter = peopleFilter(people);
      return { is: filter, isNot: not(filter) };
    }
    case 'bills':
      return { is: BILL, isNot: not(BILL) };
    default:
      return { is: NEWSLETTER, isNot: not(NEWSLETTER) };
  }
}

/**
 * The same query narrowed to one section, or with every section taken out
 * ('rest'). A section leaves out what the ones before it show, so each
 * message is listed once. With conversations on, a conversation is pinned
 * when any of its messages is, and unread while any of them is.
 */
export function sectionSpec(base: QuerySpec, section: Section, sections: readonly ExtraSection[], people: readonly string[] = []): QuerySpec {
  const threads = base.args?.collapseThreads === true;
  const at = section === 'rest' ? sections.length : sections.indexOf(section);
  const parts: JmapFilter[] = sections.slice(0, Math.max(0, at)).map((earlier) => sectionFilters(earlier, threads, people).isNot);
  if (section !== 'rest') parts.push(sectionFilters(section, threads, people).is);
  return { ...base, filter: andFilters((base.filter as JmapFilter | undefined) ?? null, ...parts) ?? undefined };
}
