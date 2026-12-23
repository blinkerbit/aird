// Chat's REST calls (aird/plugins/chat/handlers.py), through the engine's HTTP
// wrapper: XSRF, timeouts and error codes come from there. Uploads with
// progress use XMLHttpRequest with the same XSRF token.
import { getEngine } from '@engine';
import type { Envelope } from '@lib/legacy/chat/e2e';
import type { V2Meta } from '../e2ee/state';
import type {
  Attachment,
  ChatLineState,
  ChatPin,
  ChatRef,
  Conversation,
  KlipyItem,
  Message,
  MessagesPage,
  Pin,
  Reaction,
  RefAccessChange,
  RefAccessState,
  SearchResult,
  UnreadSummary,
  UserHit,
} from './types';

const http = () => getEngine().http;
const enc = encodeURIComponent;
const conv = (id: string) => `/api/chat/conversations/${enc(id)}`;
const msg = (cid: string, mid: string) => `${conv(cid)}/messages/${enc(mid)}`;

export type MessagesQuery =
  | { readonly after_id: string; readonly limit?: number }
  | { readonly before_id: string; readonly limit?: number }
  | { readonly ids: string }
  | { readonly limit?: number };

/** A sealed body: the old version 1, or version 2 in end-to-end chats (apps/chat/e2ee). */
export type SealedBody = Envelope | V2Meta;

/** A text message body: encrypted (the normal case) or plain. `push` is the sealed push of an end-to-end chat. */
export type TextBody =
  | { readonly e2e: SealedBody; readonly mentions: readonly string[]; readonly reply_to_id?: string; readonly push?: unknown }
  | { readonly type: 'text'; readonly body: string; readonly reply_to_id?: string };

export interface UploadInput {
  readonly files?: readonly File[];
  /** Server paths of the person's own files ("/folder/name"). */
  readonly sourcePaths?: readonly string[];
  readonly e2e?: SealedBody | null;
  readonly mentions?: readonly string[];
  /** The sealed push of an end-to-end chat (docs/e2ee-format.md §8). */
  readonly push?: unknown;
  readonly caption?: string;
  readonly replyTo?: string | null;
  readonly voice?: boolean;
  readonly onProgress?: (fraction: number) => void;
  readonly signal?: AbortSignal;
}

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

export const chatApi = {
  /** Loads a person's picture past the browser's copy, which is then the new one. */
  renewAvatar: (username: string) => http().get<Blob>(avatarUrl(username), { expect: 'blob', cache: 'reload' }),
  conversations: () => http().get<{ conversations: Conversation[] }>('/api/chat/conversations'),
  messages: (id: string, query: MessagesQuery = {}, signal?: AbortSignal) =>
    http().get<MessagesPage>(`${conv(id)}/messages`, { query, ...(signal ? { signal } : {}) }),
  sendText: (id: string, body: TextBody) =>
    http().post<{ message: Message }>(`${conv(id)}/messages`, { type: 'text', ...body }),
  sendGif: (id: string, klipyId: string, replyTo?: string | null) =>
    http().post<{ message: Message }>(`${conv(id)}/messages`, {
      type: 'gif',
      klipy_id: klipyId,
      ...(replyTo ? { reply_to_id: replyTo } : {}),
    }),
  edit: (cid: string, mid: string, body: { readonly e2e: SealedBody; readonly mentions: readonly string[]; readonly push?: unknown } | { readonly body: string }) =>
    http().patch<{ message: Message }>(msg(cid, mid), body),
  remove: (cid: string, mid: string) => http().del<{ deleted: boolean; message_id: string }>(msg(cid, mid)),
  react: (cid: string, mid: string, emoji: string) =>
    http().post<{ reactions: Reaction[] }>(`${msg(cid, mid)}/reactions`, { emoji }),
  pin: (cid: string, mid: string) => http().post<{ pins: Pin[] }>(`${msg(cid, mid)}/pin`, {}),
  unpin: (cid: string, mid: string) => http().del<{ pins: Pin[] }>(`${msg(cid, mid)}/pin`),
  forward: (cid: string, mid: string, targets: readonly string[], e2e?: Readonly<Record<string, SealedBody>>) =>
    http().post<{ results: { conversation_id: string; ok: boolean; message_id?: string; error?: string }[] }>(
      `${msg(cid, mid)}/forward`,
      { conversation_ids: targets, ...(e2e ? { e2e } : {}) },
    ),
  saveCopy: (cid: string, mid: string, index: number, destDir: string) =>
    http().post<{ saved_rel: string; already_owner?: boolean; size_bytes?: number }>(`${msg(cid, mid)}/save-copy`, { dest_dir: destDir }, {
      query: { i: index },
    }),
  read: (cid: string, messageId: string, decrypted: boolean) =>
    http().post<{ ok: boolean }>(`${conv(cid)}/read`, { message_id: messageId, decrypted }),
  startDirect: (username: string) => http().post<{ conversation: Conversation }>('/api/chat/conversations', { username }),
  startGroup: (title: string, members: readonly string[]) =>
    http().post<{ conversation: Conversation }>('/api/chat/conversations', { title, members }),
  rename: (cid: string, title: string) => http().patch<{ conversation: Conversation }>(conv(cid), { title }),
  /** A group photo; in an end-to-end group an encrypted object with the epoch its key is from. */
  setAvatar: (cid: string, file: File, e2eEpoch?: number) => {
    const form = new FormData();
    form.append('avatar', file);
    return http().request<{ ok: boolean; conversation: Conversation }>(`${conv(cid)}/avatar`, {
      method: 'POST',
      body: form,
      timeoutMs: 0,
      ...(e2eEpoch ? { query: { e2e_epoch: e2eEpoch } } : {}),
    });
  },
  mute: (cid: string, muted: boolean) => http().post<{ muted: boolean }>(`${conv(cid)}/mute`, { muted }),
  addMember: (cid: string, username: string) =>
    http().post<{ conversation: Conversation }>(`${conv(cid)}/members`, { username }),
  removeMember: (cid: string, username: string) =>
    http().del<{ removed: boolean }>(`${conv(cid)}/members`, { query: { username } }),
  leave: (cid: string) => http().del<{ removed: boolean }>(`${conv(cid)}/members`),
  deleteConversation: (cid: string) => http().del<{ ok: boolean; deleted: boolean }>(conv(cid)),
  answerRequest: (cid: string, action: 'accept' | 'decline') =>
    http().post<{ ok: boolean; conversation?: Conversation }>(`${conv(cid)}/request`, { action }),
  unread: () => http().get<UnreadSummary>('/api/chat/unread'),
  searchUsers: (q: string, signal?: AbortSignal) =>
    http().get<{ users: UserHit[] }>('/api/users/search', { query: { q }, ...(signal ? { signal } : {}) }),
  search: (q: string, signal?: AbortSignal) =>
    http().get<{ results: SearchResult[] }>('/api/chat/search', { query: { q }, ...(signal ? { signal } : {}) }),
  klipy: (q: string, offset: number, signal?: AbortSignal) =>
    http().get<{ results: KlipyItem[]; next: number | null }>('/api/chat/klipy', {
      query: { q, offset },
      ...(signal ? { signal } : {}),
    }),
  refs: (cid: string) => http().get<{ refs: ChatRef[]; pins?: ChatPin[]; lines?: ChatLineState[] }>(`${conv(cid)}/refs`),
  /** Pin an email, event or file (by its reference name) to the shelf. */
  addPin: (cid: string, pin: { readonly kind: string; readonly name: string }) => http().post<{ pin: ChatPin }>(`${conv(cid)}/refs`, pin),
  addRef: (cid: string, ref: { readonly kind: string; readonly id: string } | { readonly kind: string; readonly slug: string }) =>
    http().post<{ ref: ChatRef }>(`${conv(cid)}/refs`, ref),
  removeRefs: (cid: string, refs: readonly { readonly kind: string; readonly id: string }[]) =>
    http().request<{ ok?: boolean }>(`${conv(cid)}/refs`, { method: 'DELETE', json: { refs } }),
  /** Who can open a linked list or poll, and whether the group carries it. */
  refAccess: (cid: string, kind: string, id: string) => http().get<RefAccessState>(`${conv(cid)}/refs/${enc(kind)}/${enc(id)}/access`),
  setRefAccess: (cid: string, kind: string, id: string, change: RefAccessChange) =>
    http().patch<RefAccessState>(`${conv(cid)}/refs/${enc(kind)}/${enc(id)}/access`, change),
  callRing: () => http().get<{ ring?: Record<string, unknown> | null; missed?: unknown }>('/api/chat/call-ring'),
  listFolder: (rel: string, signal?: AbortSignal) =>
    http().get<{ files: { name: string; is_dir: boolean }[] }>(`/api/files/${rel.split('/').filter(Boolean).map(enc).join('/')}`, {
      ...(signal ? { signal } : {}),
    }),
};

/** Where an attachment is fetched (index i of the message's attachments). */
export function fileUrl(cid: string, mid: string, index: number, download = false): string {
  return `${msg(cid, mid)}/file?i=${index}${download ? '&dl=1' : ''}`;
}

export function avatarUrl(username: string): string {
  return `/api/avatar/${enc(username)}`;
}

export function attachmentName(att: Attachment): string {
  return att.original_name || 'file';
}

/**
 * Upload files and/or server paths as one message (POST …/attach). Progress
 * comes from XMLHttpRequest, as the engine's fetch can't report uploads.
 */
export function uploadAttachments(cid: string, input: UploadInput): Promise<Message | null> {
  const form = new FormData();
  if (input.e2e) {
    form.append('e2e', JSON.stringify(input.e2e));
    form.append('mentions', JSON.stringify(input.mentions ?? []));
    if (input.push) form.append('push', JSON.stringify(input.push));
  } else if (input.caption) {
    form.append('caption', input.caption);
  }
  if (input.replyTo) form.append('reply_to_id', input.replyTo);
  if (input.voice) form.append('media_kind', 'voice');
  for (const path of input.sourcePaths ?? []) form.append('source_path', path);
  for (const file of input.files ?? []) form.append('file', file, file.name);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${conv(cid)}/attach`);
    xhr.setRequestHeader('X-XSRFToken', getEngine().http.xsrf());
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && event.total > 0) input.onProgress?.(event.loaded / event.total);
    });
    xhr.addEventListener('load', () => {
      let data: { message?: Message; error?: string } = {};
      try {
        data = JSON.parse(xhr.responseText || '{}') as typeof data;
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300 && !data.error) resolve(data.message ?? null);
      else reject(new UploadError(data.error || `HTTP ${xhr.status}`, xhr.status));
    });
    xhr.addEventListener('error', () => reject(new UploadError('offline', 0)));
    xhr.addEventListener('abort', () => reject(new DOMException('Upload stopped', 'AbortError')));
    input.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(form);
  });
}
