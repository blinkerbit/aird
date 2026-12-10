// Mailboxes (folders) of one account: a live query of all of them, read as a
// tree with role folders first, plus lookups by id and by role.
import { getEngine, useQuery } from '@engine';
import type { MessageKey } from '@contracts/ui';
import { t } from '@shell';
import { MAILBOX_PROPS } from './props';
import type { Mailbox, MailboxRole } from './types';
import { whereOf } from './types';

export interface MailboxNode {
  readonly mailbox: Mailbox;
  readonly depth: number;
  readonly children: readonly MailboxNode[];
}

export interface MailboxSet {
  readonly account: string;
  readonly list: readonly Mailbox[];
  readonly byId: ReadonlyMap<string, Mailbox>;
  readonly byRole: ReadonlyMap<string, Mailbox>;
  readonly tree: readonly MailboxNode[];
  readonly status: 'loading' | 'ready' | 'error';
  readonly stale: boolean;
  readonly refresh: () => void;
}

/** Standard folders, in the order people expect them. */
export const ROLE_ORDER: readonly MailboxRole[] = ['inbox', 'snoozed', 'drafts', 'scheduled', 'sent', 'archive', 'important', 'memos', 'junk', 'trash'];

const ROLE_ICONS: Readonly<Record<string, string>> = {
  inbox: 'inbox',
  drafts: 'square-pen',
  sent: 'send',
  trash: 'trash',
  junk: 'shield-alert',
  archive: 'archive',
  important: 'flag',
  memos: 'sticky-note',
  scheduled: 'calendar-clock',
  snoozed: 'alarm-clock',
  all: 'mails',
  flagged: 'star',
};

/** Folders that can't be deleted or renamed in the UI. */
export const PROTECTED_ROLES: ReadonlySet<string> = new Set(['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'scheduled', 'snoozed']);

export function mailboxIcon(mailbox: Mailbox | undefined): string {
  return (mailbox?.role && ROLE_ICONS[mailbox.role]) || 'folder';
}

/** The name people see: role folders in their language, others as named. */
export function mailboxName(mailbox: Mailbox | undefined): string {
  if (!mailbox) return '';
  if (mailbox.role && (ROLE_ORDER as readonly string[]).includes(mailbox.role)) return t(`mail.role.${mailbox.role}` as MessageKey);
  return mailbox.name ?? '';
}

function rank(mailbox: Mailbox): number {
  const at = mailbox.role ? ROLE_ORDER.indexOf(mailbox.role) : -1;
  return at < 0 ? ROLE_ORDER.length : at;
}

export function compareMailboxes(a: Mailbox, b: Mailbox): number {
  return rank(a) - rank(b) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.name ?? '').localeCompare(b.name ?? '');
}

/** Folders as a tree (parents before children, siblings in order). */
export function buildTree(list: readonly Mailbox[]): MailboxNode[] {
  const children = new Map<string | null, Mailbox[]>();
  const ids = new Set(list.map((mailbox) => mailbox.id));
  for (const mailbox of list) {
    const parent = mailbox.parentId && ids.has(mailbox.parentId) ? mailbox.parentId : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(mailbox);
    children.set(parent, siblings);
  }
  const grow = (parent: string | null, depth: number, seen: Set<string>): MailboxNode[] =>
    (children.get(parent) ?? [])
      .filter((mailbox) => !seen.has(mailbox.id))
      .sort(compareMailboxes)
      .map((mailbox) => {
        const next = new Set(seen).add(mailbox.id);
        return { mailbox, depth, children: grow(mailbox.id, depth + 1, next) };
      });
  return grow(null, 0, new Set());
}

/** Every node of a tree in display order. */
export function flattenTree(nodes: readonly MailboxNode[]): MailboxNode[] {
  return nodes.flatMap((node) => [node, ...flattenTree(node.children)]);
}

/** "Projects / Alpha": the folder's path, for pickers and chips. */
export function mailboxPath(mailbox: Mailbox, byId: ReadonlyMap<string, Mailbox>): string {
  const parts = [mailboxName(mailbox)];
  let parent = mailbox.parentId ? byId.get(mailbox.parentId) : undefined;
  const seen = new Set([mailbox.id]);
  while (parent && !seen.has(parent.id)) {
    seen.add(parent.id);
    parts.unshift(mailboxName(parent));
    parent = parent.parentId ? byId.get(parent.parentId) : undefined;
  }
  return parts.join(' / ');
}

/** Ids of a folder and every folder under it. */
export function descendants(id: string, list: readonly Mailbox[]): string[] {
  const out = [id];
  for (let at = 0; at < out.length; at += 1) {
    for (const mailbox of list) if (mailbox.parentId === out[at] && !out.includes(mailbox.id)) out.push(mailbox.id);
  }
  return out;
}

const EMPTY: MailboxSet = {
  account: '',
  list: [],
  byId: new Map(),
  byRole: new Map(),
  tree: [],
  status: 'loading',
  stale: false,
  refresh: () => undefined,
};

/** Read the records of a mailbox query (subscribes the component to each). */
export function readMailboxes(account: string, ids: readonly (string | undefined)[]): Mailbox[] {
  const engine = getEngine();
  const where = whereOf(account, 'Mailbox');
  const list: Mailbox[] = [];
  for (const id of ids) {
    if (!id) continue;
    const record = engine.record<Mailbox>(where, id).value;
    if (record) list.push(record);
  }
  return list;
}

/** Every folder of the account, live. */
export function useMailboxes(account: string | null): MailboxSet {
  const query = useQuery(
    account ? { source: 'jmap', account, type: 'Mailbox', properties: MAILBOX_PROPS, pageSize: 500, sort: [{ property: 'sortOrder' }, { property: 'name' }] } : null,
  );
  if (!account) return EMPTY;
  const list = readMailboxes(account, query.ids);
  const byId = new Map(list.map((mailbox) => [mailbox.id, mailbox]));
  const byRole = new Map<string, Mailbox>();
  for (const mailbox of list) if (mailbox.role && !byRole.has(mailbox.role)) byRole.set(mailbox.role, mailbox);
  return {
    account,
    list,
    byId,
    byRole,
    tree: buildTree(list),
    status: query.status,
    stale: query.stale,
    refresh: () => query.refresh(),
  };
}
