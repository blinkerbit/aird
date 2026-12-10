// Where Mail is, as a URL: /mail?account=…&box=…&q=…&email=… Every view has a
// link (back and forward work, notifications open the right message), and the
// screen never remounts while moving around inside Mail.
import { navigate } from '@shell';

/** Views that gather mail from every account. */
export const COMBINED_VIEWS = ['inboxes', 'sent', 'drafts', 'trash', 'archive', 'junk', 'all', 'unread', 'starred', 'scheduled'] as const;
export type CombinedView = (typeof COMBINED_VIEWS)[number];

export type SearchScope = 'mail' | 'everything' | 'folder';

export interface MailRoute {
  /** Account shown; null: the primary account. */
  readonly account: string | null;
  /** Folder shown; null: the account's inbox. */
  readonly box: string | null;
  /** A view across accounts ('all:inboxes'), a tag ('tag:$label'), a saved search ('saved:<id>') or an inbox tab ('tab:<id>'). */
  readonly view: string | null;
  /** The search typed (the query language). */
  readonly q: string;
  readonly scope: SearchScope;
  /** The message open in the reader (its conversation opens). */
  readonly email: string | null;
  /** Account of the open message, when it differs from the list's. */
  readonly emailAccount: string | null;
  /** 'full': the reader fills the screen. */
  readonly reader: 'full' | null;
  /** 'new', 'mailto:…', or a draft id to continue. */
  readonly compose: string | null;
  /** A popped-out window (?solo=1): only the composer or reader, no folders or list. */
  readonly solo?: boolean;
}

const SCOPES: readonly SearchScope[] = ['mail', 'everything', 'folder'];

export function readRoute(query: Readonly<Record<string, string>>): MailRoute {
  const scope = SCOPES.find((item) => item === query.scope) ?? 'mail';
  return {
    account: query.account || null,
    box: query.box || null,
    view: query.view || null,
    q: query.q ?? '',
    scope,
    email: query.email || null,
    emailAccount: query.emailAccount || null,
    reader: query.reader === 'full' ? 'full' : null,
    compose: query.compose || null,
    solo: query.solo === '1',
  };
}

/** The URL for a route; empty values are left out so links stay short. */
export function routeUrl(route: Partial<MailRoute>): string {
  const params = new URLSearchParams();
  const put = (key: string, value: string | null | undefined) => {
    if (value) params.set(key, value);
  };
  put('account', route.account);
  put('box', route.box);
  put('view', route.view);
  put('q', route.q);
  if (route.scope && route.scope !== 'mail') params.set('scope', route.scope);
  put('email', route.email);
  put('emailAccount', route.emailAccount);
  put('reader', route.reader);
  put('compose', route.compose);
  if (route.solo) params.set('solo', '1');
  const text = params.toString();
  return text ? `/mail?${text}` : '/mail';
}

/** Go to a route built from the current one: go(route, { email: id }). */
export function go(from: MailRoute, patch: Partial<MailRoute>, options: { replace?: boolean } = {}): void {
  navigate(routeUrl({ ...from, ...patch }), options);
}

/** A new place to look at mail: drops the open message and the search. */
export function place(from: MailRoute, patch: Partial<MailRoute>): Partial<MailRoute> {
  return { ...from, box: null, view: null, q: '', email: null, emailAccount: null, reader: null, ...patch };
}

/** The link a notification opens for one message. */
export function messageUrl(account: string, email: string): string {
  return routeUrl({ account, email });
}
