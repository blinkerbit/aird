// What the server put on a shared-link page (aird/next/share/guest.py):
//   <div id="app" data-section="share" data-view="list|verify|missing|expired|people|refused|p2p"
//        data-share=<id> data-room=<room> data-error=<why the room can't be joined>>
//   <script id="files-json">["path", …]</script>     (list; aird-cli reads it too)
//   <script id="share-json">{v:1, id, kind, …}</script>  (list)

export type GuestView = 'list' | 'verify' | 'missing' | 'expired' | 'people' | 'refused' | 'p2p';
export type ShareKind = 'static' | 'dynamic' | 'tag';

export interface GuestFile {
  readonly path: string;
  /** Null when the file is gone (moved or deleted since it was shared). */
  readonly size: number | null;
  /** Seconds since 1970, or null. */
  readonly modified: number | null;
}

export interface ShareInfo {
  readonly id: string;
  readonly kind: ShareKind;
  readonly tag: string;
  /** ISO date-time the link stops working, or ''. */
  readonly expires: string;
  /** The viewer may change which files are in it (signed in, an editor). */
  readonly canEdit: boolean;
  readonly signedIn: boolean;
  /** Who shared it (only for signed-in viewers), or ''. */
  readonly owner: string;
  readonly files: readonly GuestFile[];
}

export interface GuestBoot {
  readonly view: GuestView;
  readonly sid: string;
  readonly share: ShareInfo | null;
  readonly room: string | null;
  readonly roomError: string | null;
}

const VIEWS: readonly GuestView[] = ['list', 'verify', 'missing', 'expired', 'people', 'refused', 'p2p'];
const SID = /^[\w-]{1,128}$/;
const ROOM = /^[\w-]{8,200}$/;

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const whole = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);

function json(doc: Document, id: string): unknown {
  const text = doc.getElementById(id)?.textContent;
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The share's files: share-json's entries, or files-json's paths when that is all there is. */
export function readFiles(info: unknown, paths: unknown): GuestFile[] {
  if (isRaw(info) && Array.isArray(info['files'])) {
    return (info['files'] as unknown[]).flatMap((raw) => {
      if (!isRaw(raw) || !str(raw['path'])) return [];
      return [{ path: str(raw['path']), size: whole(raw['size']), modified: whole(raw['modified']) }];
    });
  }
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string' && path !== '').map((path) => ({ path, size: 0, modified: null })) : [];
}

export function readShare(sid: string, info: unknown, paths: unknown): ShareInfo {
  const raw: Raw = isRaw(info) ? info : {};
  const kind = str(raw['kind']);
  return {
    id: sid,
    kind: kind === 'dynamic' || kind === 'tag' ? kind : 'static',
    tag: str(raw['tag']),
    expires: str(raw['expires']),
    canEdit: raw['canEdit'] === true,
    signedIn: raw['signedIn'] === true,
    owner: str(raw['owner']),
    files: readFiles(info, paths),
  };
}

export function readBoot(root: HTMLElement | null, doc: Document): GuestBoot {
  const data = root?.dataset ?? {};
  const view = VIEWS.find((name) => name === data['view']) ?? 'missing';
  const sid = SID.test(data['share'] ?? '') ? (data['share'] ?? '') : '';
  if (view === 'p2p') {
    const room = ROOM.test(data['room'] ?? '') ? (data['room'] ?? '') : null;
    return { view, sid: '', share: null, room, roomError: data['error'] || null };
  }
  if (!sid) return { view: 'missing', sid: '', share: null, room: null, roomError: null };
  const share = view === 'list' ? readShare(sid, json(doc, 'share-json'), json(doc, 'files-json')) : null;
  return { view, sid, share, room: null, roomError: null };
}
