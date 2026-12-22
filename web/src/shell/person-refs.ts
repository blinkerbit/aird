// People, contacts and groups as references (docs/references-plan.md: "Signs",
// "Groups as people: @@", "More features" 7). Registered by the shell, so they
// are there whatever sections someone has:
//
//   registerPeopleRefs();          // once, at start (shell/refs.ts)
//
// This file is in the first load, so it holds only the kinds themselves: what
// they search with (./person-search) and their peeks and large view (the
// person's hub, ./person-peek) load on first use.
import { WORDS, type RefOption, type RefToken, type ResolvedRef } from '@contracts/refs';
import { t } from '@lib/i18n';
import { registerRefKinds, type FullKindDef } from '@lib/refs/registry';

/** The app's own link for a token (lib/refs/api's refPath, without loading it). */
function pathOf(token: RefToken): string {
  return `/r/${WORDS[token.kind]}/${token.name.split('/').map(encodeURIComponent).join('/')}`;
}

/** A name the server keeps for an option (lib/refs/api, loaded when needed). */
async function minted(option: RefOption): Promise<string> {
  return option.name || (await import('@lib/refs/api')).serverName(option);
}

// ── Groups ─────────────────────────────────────────────────────────────────

export type GroupKind = 'chat' | 'tag' | 'org';

export function groupKindOf(id: string): GroupKind | null {
  const kind = id.split(':', 1)[0];
  return kind === 'chat' || kind === 'tag' || kind === 'org' ? kind : null;
}

const GROUP_ICONS: Readonly<Record<GroupKind, string>> = { chat: 'message', tag: 'tag', org: 'building' };

export function groupIcon(id: string): string {
  const kind = groupKindOf(id);
  return kind ? GROUP_ICONS[kind] : 'users';
}

/** "Chat group", "Access tag", "Organization group". */
export function groupKindName(id: string): string {
  const kind = groupKindOf(id);
  return kind ? t(`contacts.refs.group.kind.${kind}`) : t('core.refs.kind.group');
}

/** Where a group lives: its chat, its tag, or its own /r/ page (organization groups have none). */
export function groupHref(item: ResolvedRef): string {
  const id = item.entity?.id ?? '';
  const kind = groupKindOf(id);
  const ref = id.slice(id.indexOf(':') + 1);
  if (kind === 'chat' && ref) return `/chat?c=${encodeURIComponent(ref)}`;
  if (kind === 'tag' && ref) return `/tags?tag=${encodeURIComponent(ref)}`;
  return pathOf(item);
}

// ── The kinds ──────────────────────────────────────────────────────────────

const peekModule = () => import('./person-peek');
const searchModule = () => import('./person-search');

export const personKind: FullKindDef = {
  kind: 'person',
  icon: 'user',
  label: 'core.refs.kind.person',
  search: async (typed, { limit, signal }) => (await searchModule()).searchPeople(typed, limit, signal),
  name: (option) => Promise.resolve(option.name ?? option.id),
  peek: () => peekModule().then((module) => ({ default: module.PersonPeek })),
  view: () => peekModule().then((module) => ({ default: module.PersonView })),
  // The person's own page: /r/person/<username> shows their hub.
  href: (item) => pathOf({ kind: 'person', name: item.entity?.id ?? item.name }),
};

export const contactKind: FullKindDef = {
  kind: 'contact',
  icon: 'contact',
  label: 'core.refs.kind.contact',
  search: async (typed, { limit, signal }) => (await searchModule()).searchContacts(typed, limit, signal),
  name: minted,
  peek: () => peekModule().then((module) => ({ default: module.ContactPeek })),
  href: (item) => item.entity?.url ?? '/contacts',
};

export const groupKind: FullKindDef = {
  kind: 'group',
  icon: 'users',
  label: 'core.refs.kind.group',
  search: async (typed, { limit, signal }) => (await searchModule()).searchGroupOptions(typed, limit, signal),
  name: minted,
  peek: () => peekModule().then((module) => ({ default: module.GroupPeek })),
  href: groupHref,
};

export const PEOPLE_KINDS: readonly FullKindDef[] = [personKind, contactKind, groupKind];

/**
 * Register the people, contact and group kinds (they win over any section's).
 * Calling it again only sets the same kinds again. Returns the undo (tests).
 */
export function registerPeopleRefs(): () => void {
  return registerRefKinds(PEOPLE_KINDS);
}
