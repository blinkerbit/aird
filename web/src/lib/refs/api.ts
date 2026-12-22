// The server's /api/refs/* calls (docs/references-api.md §2 "HTTP"), for the
// kit and for sections:
//
//   const name = await serverName(option);                  // registry short name (mail, events, files)
//   await askAccess(token);                                 // "Ask for access"
//   const places = await linkedFrom(token);                 // "Linked from", only places you can open
//   await setUses({ kind: 'chat.conversation', id, title }, tokens);  // places the server can't read
//   const id = await shareRef({ token, place, snapshot });  // "Let people here see it?" → yes
import type { RefKind, RefOption, RefToken } from '@contracts/refs';
import { WORDS } from '@contracts/refs';
import { refsHttp } from './config';
import { tokenText } from './parse';
import { invalidateRefs } from './resolve';

/** What each RefKind is as an EntityKind (the shared drag format, search hits). */
export const REF_ENTITY: Readonly<Record<RefKind, string>> = {
  person: 'person',
  group: 'group',
  tag: 'tags.tag',
  list: 'lists.list',
  line: 'lists.item',
  poll: 'polls.poll',
  meet: 'meet.room',
  mail: 'mail.email',
  event: 'calendar.event',
  file: 'files.path',
  contact: 'contacts.card',
};

const ENTITY_REF: ReadonlyMap<string, RefKind> = new Map((Object.entries(REF_ENTITY) as [RefKind, string][]).map(([kind, entity]) => [entity, kind]));

/** The RefKind for an EntityKind, or null when it has none (a mailbox, a share link). */
export function refKindOf(entity: string): RefKind | null {
  return ENTITY_REF.get(entity) ?? null;
}

/** The app's own link for a token: '/r/list/groceries-nov7-ab12' (a line: '/r/line/<slug>/<name>'). */
export function refPath(token: RefToken): string {
  return `/r/${WORDS[token.kind]}/${token.name.split('/').map(encodeURIComponent).join('/')}`;
}

export interface NamedRef {
  readonly kind: RefKind;
  readonly name: string;
  /** The token text, '>>invoice-march-1a2b'. */
  readonly token: string;
}

/** The registry's short name for an item, minted the first time (POST /api/refs/names). */
export async function nameFor(item: { readonly kind: RefKind; readonly id: string; readonly accountId?: string; readonly title: string }): Promise<NamedRef> {
  const body: Record<string, string> = { kind: item.kind, id: item.id, title: item.title };
  if (item.accountId) body.accountId = item.accountId;
  const answer = await refsHttp().post<Partial<NamedRef>>('/api/refs/names', body);
  const name = String(answer.name ?? '');
  if (!name) throw new Error('No short name came back.');
  return { kind: item.kind, name, token: answer.token ?? tokenText({ kind: item.kind, name }) };
}

/** For a RefKindDef's name(): the registry's short name for a picked option. */
export async function serverName(option: RefOption): Promise<string> {
  return (await nameFor(option)).name;
}

/** "Ask for access": notifies the owner (at most once a day per item). */
export async function askAccess(token: RefToken): Promise<void> {
  await refsHttp().post('/api/refs/access', { kind: token.kind, name: token.name });
}

/** The owner's answer to an access request (Notifications' Allow and Deny). */
export async function answerAccess(requestId: string, allow: boolean): Promise<void> {
  await refsHttp().post(`/api/refs/access/${encodeURIComponent(requestId)}`, { allow });
  invalidateRefs();
}

export interface LinkedPlace {
  readonly place_kind: string;
  readonly place_id: string;
  /** Sealed (`e2e1.…`) when the place is end to end: it opens in `space` / `field` (kit/ref openedText). */
  readonly title: string;
  readonly url: string;
  readonly space?: string;
  readonly field?: string;
}

/** Where an item is referenced, only places this person can open. */
export async function linkedFrom(token: RefToken, signal?: AbortSignal): Promise<readonly LinkedPlace[]> {
  const answer = await refsHttp().get<{ places?: LinkedPlace[] }>('/api/refs/linked', {
    query: { kind: token.kind, name: token.name },
    ...(signal ? { signal } : {}),
  });
  return (answer.places ?? []).filter((place) => typeof place.url === 'string' && place.url.startsWith('/'));
}

export interface UsePlace {
  /** An EntityKind: 'chat.conversation', 'mail.email'. */
  readonly kind: string;
  readonly id: string;
  readonly title?: string;
  /** In a chat: the message's id (for "Linked from" to jump to it). */
  readonly message?: string;
}

/**
 * The references in a place the server can't read (an encrypted chat
 * message, a sent mail). Replaces that place's set; send [] when they're gone.
 */
export async function setUses(place: UsePlace, tokens: readonly RefToken[], audience?: readonly string[]): Promise<void> {
  const body: Record<string, unknown> = { place, tokens: tokens.map((token) => ({ kind: token.kind, name: token.name })) };
  if (audience) body.audience = audience;
  await refsHttp().post('/api/refs/uses', body);
}

export interface ShareRequest {
  readonly token: RefToken;
  readonly place: { readonly kind: string; readonly id: string };
  /** The section's snapshot (RefKindExtras.snapshot). */
  readonly snapshot: unknown;
  readonly files?: readonly unknown[];
}

/** A read-only copy of your own email, event or file for the people of a place. Returns its id. */
export async function shareRef(request: ShareRequest): Promise<string> {
  const body: Record<string, unknown> = {
    kind: request.token.kind,
    name: request.token.name,
    place: request.place,
    snapshot: request.snapshot,
  };
  if (request.files) body.files = request.files;
  const answer = await refsHttp().post<{ id?: string }>('/api/refs/shares', body);
  invalidateRefs(request.token.kind);
  return String(answer.id ?? '');
}

export async function unshareRef(id: string): Promise<void> {
  await refsHttp().del(`/api/refs/shares/${encodeURIComponent(id)}`);
}

/**
 * GET /api/refs/shares/<id>. For an end-to-end place the snapshot is sealed,
 * `{e2e: "e2e1.…", files?, start?}`, opening in `space` / `field`; pass the
 * share through kit/ref openSharedCopy (and its files through openSharedFile).
 */
export interface RefShare {
  readonly id: string;
  readonly kind?: RefKind;
  readonly name?: string;
  readonly owner?: string;
  readonly place?: { readonly kind: string; readonly id: string };
  readonly createdAt?: number;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly space?: string;
  readonly field?: string;
}

/** A shared copy's snapshot (for a section's peek or view when the item came with a shareId). */
export function fetchShare<T = unknown>(id: string, signal?: AbortSignal): Promise<T> {
  return refsHttp().get<T>(`/api/refs/shares/${encodeURIComponent(id)}`, signal ? { signal } : undefined);
}

/** The URL of a shared copy's nth file. */
export function shareFileUrl(id: string, index: number): string {
  return `/api/refs/shares/${encodeURIComponent(id)}/files/${index}`;
}

export interface RefGroup {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly members: number;
  readonly token: string;
}

/** Groups you are in, for the @@ suggestions. */
export async function searchGroups(q: string, signal?: AbortSignal): Promise<readonly RefGroup[]> {
  const answer = await refsHttp().get<{ groups?: RefGroup[] }>('/api/refs/groups', { query: { q }, ...(signal ? { signal } : {}) });
  return answer.groups ?? [];
}

/**
 * "Copy reference": the token as text (pasted into Aird it becomes a chip
 * again) and, where the clipboard takes HTML, a link with the title.
 */
export async function copyReference(token: RefToken, title = '', origin: string = globalThis.location.origin): Promise<void> {
  const text = tokenText(token);
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!clipboard) throw new Error('No clipboard here.');
  const Item = (globalThis as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem;
  if (Item && typeof clipboard.write === 'function' && title) {
    const href = origin + refPath(token);
    const label = `${text.slice(0, text.length - token.name.length)} ${title}`;
    const html = `<a href="${escapeAttr(href)}">${escapeText(label)}</a>`;
    try {
      await clipboard.write([new Item({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })]);
      return;
    } catch {
      // Some browsers take only text: fall through.
    }
  }
  await clipboard.writeText(text);
}

export function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
