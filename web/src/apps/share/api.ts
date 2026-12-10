// Every request the Share screens make. Shares keep their old endpoints (the
// Android app and aird-cli use them too); Received and P2P have JSON of their
// own under /api/share (aird/next/share/handlers.py).
import { getEngine } from '@engine';
import { encodePath, joinPath, parentPath } from '@lib/files';
import type { Share } from './model';
import { toShare } from './model';

const http = () => getEngine().http;

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface ShareLists {
  /** Shares this person made. */
  readonly mine: readonly Share[];
  /** Shares others made that name this person. */
  readonly withMe: readonly Share[];
}

export async function listShares(signal?: AbortSignal): Promise<ShareLists> {
  const reply = await http().get<unknown>('/share/list', signal ? { signal } : {});
  const shares = isRaw(reply) && isRaw(reply['shares']) ? Object.values(reply['shares']) : [];
  const withMe = isRaw(reply) && Array.isArray(reply['shared_with_me']) ? (reply['shared_with_me'] as unknown[]) : [];
  return {
    mine: shares.map(toShare).filter((share): share is Share => share !== null),
    withMe: withMe.map(toShare).filter((share): share is Share => share !== null),
  };
}

/** At most this many folders are listed to learn what a selection holds. */
const MOST_FOLDERS = 8;

/**
 * Which of `paths` are folders, for callers that didn't say (Files' selection
 * carries only paths): one listing of each folder they are in, the picker's
 * own endpoint. Paths it couldn't learn about are missing from the answer.
 */
export async function folderKinds(paths: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, boolean>> {
  const wanted = new Set(paths);
  const kinds = new Map<string, boolean>();
  const parents = [...new Set(paths.map(parentPath))].slice(0, MOST_FOLDERS);
  await Promise.all(
    parents.map(async (parent) => {
      try {
        const reply = await http().get<unknown>(`/api/files/${encodePath(parent)}`, signal ? { signal } : {});
        const entries: unknown[] = isRaw(reply) && Array.isArray(reply['files']) ? reply['files'] : [];
        for (const entry of entries) {
          if (!isRaw(entry) || typeof entry['name'] !== 'string') continue;
          const path = joinPath(parent, entry['name']);
          if (wanted.has(path)) kinds.set(path, entry['is_dir'] === true);
        }
      } catch {
        // Unknown stays unknown: it is still shared, only not offered as a live folder.
      }
    }),
  );
  return kinds;
}

/**
 * The shares that include `path`, by the rule that sets the "shared" mark in
 * file listings (a folder above it, a tag it has, the share's file filters).
 * Rows are lean: no expiry or owner flags; the full ones come from /share/list.
 */
export async function sharesForPath(path: string, signal?: AbortSignal): Promise<Share[]> {
  const reply = await http().get<unknown>('/api/share/details', { query: { path }, ...(signal ? { signal } : {}) });
  const rows: unknown[] = isRaw(reply) && Array.isArray(reply['shares']) ? reply['shares'] : [];
  return rows.map(toShare).filter((share): share is Share => share !== null);
}

export async function shareDetails(id: string, signal?: AbortSignal): Promise<Share> {
  const reply = await http().get<unknown>('/api/share/details_by_id', { query: { id }, ...(signal ? { signal } : {}) });
  const share = toShare(isRaw(reply) ? reply['share'] : null);
  if (!share) throw new Error('Share not found');
  return share;
}

export interface NewShare {
  readonly paths: readonly string[];
  readonly share_type: 'static' | 'dynamic';
  readonly allowed_users: readonly string[];
  readonly modify_users: readonly string[];
  readonly disable_token: boolean;
  readonly expiry_date: string | null;
  readonly allow_list: readonly string[];
  readonly avoid_list: readonly string[];
}

export interface Created {
  readonly id: string;
  readonly url: string;
  readonly code: string | null;
}

export async function createShare(body: NewShare): Promise<Created> {
  const reply = await http().post<unknown>('/share/create', body);
  const id = isRaw(reply) && typeof reply['id'] === 'string' ? reply['id'] : '';
  if (!id) throw new Error('No share id');
  const url = isRaw(reply) && typeof reply['url'] === 'string' ? reply['url'] : `/shared/${encodeURIComponent(id)}`;
  const code = isRaw(reply) && typeof reply['secret_token'] === 'string' ? reply['secret_token'] : null;
  return { id, url, code };
}

/** Fields of /share/update; only those sent change. Editors may send only paths and remove_files. */
export interface ShareChange {
  readonly share_type?: 'static' | 'dynamic';
  readonly allowed_users?: readonly string[];
  readonly modify_users?: readonly string[];
  readonly disable_token?: boolean;
  readonly rotate_token?: boolean;
  readonly expiry_date?: string | null;
  readonly allow_list?: readonly string[];
  readonly avoid_list?: readonly string[];
  /** The whole new list of paths. */
  readonly paths?: readonly string[];
  readonly remove_files?: readonly string[];
}

export interface Updated {
  /** A new access code, when one was made. */
  readonly code: string | null;
}

export async function updateShare(id: string, change: ShareChange): Promise<Updated> {
  const reply = await http().post<unknown>('/share/update', { share_id: id, ...change });
  const code = isRaw(reply) && typeof reply['new_token'] === 'string' ? reply['new_token'] : null;
  return { code };
}

export async function revokeShare(id: string): Promise<void> {
  // The endpoint reads `id` as a form or query argument and answers JSON to JSON clients.
  await http().post('/share/revoke', undefined, { query: { id }, headers: { Accept: 'application/json' } });
}

// ----------------------------------------------------------------------- received

export type ReceivedSource = 'chat' | 'share' | 'mail' | 'tag';

/** One thing someone sent you (ShareReceivedItem in tests/next/share/wire_share.json). */
export interface ReceivedItem {
  readonly key: string;
  readonly source: ReceivedSource;
  readonly name: string;
  readonly sender: string;
  readonly senderName?: string;
  readonly size: number;
  readonly when: string;
  readonly detail: string;
  readonly href: string;
  readonly tagIds: readonly number[];
  readonly kind?: 'file' | 'folder' | 'collection';
  readonly shareId?: string;
  readonly shareUrl?: string;
  readonly canEdit?: true;
  readonly messageId?: string;
}

export interface ReceivedList {
  readonly items: readonly ReceivedItem[];
  readonly truncated: boolean;
  /** Whether attachments from email can be asked for. */
  readonly mail: 'ok' | 'off';
}

const SOURCES: readonly ReceivedSource[] = ['chat', 'share', 'mail', 'tag'];

function toItem(raw: unknown): ReceivedItem | null {
  if (!isRaw(raw) || typeof raw['key'] !== 'string' || !SOURCES.includes(raw['source'] as ReceivedSource)) return null;
  const tagIds = Array.isArray(raw['tagIds']) ? raw['tagIds'].filter((id): id is number => typeof id === 'number') : [];
  return { ...(raw as unknown as ReceivedItem), tagIds };
}

const items = (value: unknown): ReceivedItem[] => (Array.isArray(value) ? value.map(toItem).filter((item): item is ReceivedItem => item !== null) : []);

export async function loadReceived(signal?: AbortSignal): Promise<ReceivedList> {
  const reply = await http().get<unknown>('/api/share/received', signal ? { signal } : {});
  const data = isRaw(reply) ? reply : {};
  return { items: items(data['items']), truncated: data['truncated'] === true, mail: data['mail'] === 'ok' ? 'ok' : 'off' };
}

export async function loadReceivedMail(signal?: AbortSignal): Promise<ReceivedItem[]> {
  // Reading the mailbox can take a while.
  const reply = await http().get<unknown>('/api/share/received', { query: { from: 'mail' }, timeoutMs: 90_000, ...(signal ? { signal } : {}) });
  return items(isRaw(reply) ? reply['items'] : []);
}

export async function setReceivedTags(key: string, tagIds: readonly number[]): Promise<number[]> {
  const reply = await http().put<unknown>('/api/share/received/tags', { key, tagIds });
  return isRaw(reply) && Array.isArray(reply['tagIds']) ? reply['tagIds'].filter((id): id is number => typeof id === 'number') : [...tagIds];
}

export async function hideReceived(key: string): Promise<void> {
  await http().post('/api/share/received/hide', { key });
}

// ---------------------------------------------------------------------------- p2p

/** Resolves when P2P is on and the access policy allows it; throws 'disabled' or 'forbidden'. */
export async function p2pAccess(room?: string): Promise<void> {
  await http().get('/api/share/p2p/access', room ? { query: { room } } : {});
}
