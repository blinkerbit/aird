// One search over /search/ws: the server walks your files and streams each
// hit, then says it's done. Each search is its own socket, closed when the
// search ends, is stopped, or another starts (the old page left them open).
// The last search stays here while the app is open, so Back from a file
// shows its results again.
import { signal } from '@preact/signals';
import type { Socket } from '@engine';
import { openSocket, SOCKET_AUTH_REFUSED } from '@engine';
import type { Query } from './query';

export interface Hit {
  /** 1-based; 0 for a file-name hit. */
  readonly line: number;
  readonly content: string;
}

export interface FileHits {
  readonly path: string;
  readonly hits: readonly Hit[];
}

export type Phase = 'connecting' | 'searching' | 'done' | 'stopped' | 'capped' | 'error' | 'signedOut';

export interface Run {
  readonly query: Query;
  readonly phase: Phase;
  /** In the order their first hit came. */
  readonly files: readonly FileHits[];
  readonly matches: number;
  /** Files looked at so far (never goes down). */
  readonly looked: number;
  /** The file being looked at. */
  readonly at: string;
  /** For 'error': the server's message, or '' when the connection was lost. */
  readonly error: string;
}

/** A search stops itself here, so a huge result can't freeze the page. */
export const MAX_MATCHES = 5000;
const FLUSH_MS = 100;

export const run = signal<Run | null>(null);
let stopCurrent: (() => void) | null = null;

type Frame = Readonly<Record<string, unknown>>;
const isFrame = (value: unknown): value is Frame => typeof value === 'object' && value !== null && !Array.isArray(value);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const str = (value: unknown) => (typeof value === 'string' ? value : '');

export const isRunning = (phase: Phase | undefined) => phase === 'connecting' || phase === 'searching';

/** Stop the running search; what it found stays. */
export function stopSearch(): void {
  stopCurrent?.();
}

export function forgetSearch(): void {
  stopSearch();
  run.value = null;
}

export function startSearch(query: Query): void {
  stopSearch();
  const order: string[] = [];
  const hitsOf = new Map<string, Hit[]>();
  const shown = new Map<string, FileHits>();
  const dirty = new Set<string>();
  let state: Omit<Run, 'files'> = { query, phase: 'connecting', matches: 0, looked: 0, at: '', error: '' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let socket: Socket<unknown> | null = null;

  const publish = () => {
    clearTimeout(timer);
    timer = undefined;
    for (const path of dirty) shown.set(path, { path, hits: hitsOf.get(path)?.slice() ?? [] });
    dirty.clear();
    run.value = { ...state, files: order.flatMap((path) => shown.get(path) ?? []) };
  };
  const later = () => {
    timer ??= setTimeout(publish, FLUSH_MS);
  };
  const end = (phase: Phase, error = '') => {
    if (finished) return;
    finished = true;
    state = { ...state, phase, error, at: '' };
    socket?.close();
    if (stopCurrent === stop) stopCurrent = null;
    publish();
  };
  const stop = () => end('stopped');
  const add = (frame: Frame) => {
    const path = str(frame['file_path']);
    let hits = hitsOf.get(path);
    if (!hits) {
      hits = [];
      hitsOf.set(path, hits);
      order.push(path);
    }
    hits.push({ line: num(frame['line_number']), content: str(frame['line_content']) });
    dirty.add(path);
    state = { ...state, matches: state.matches + 1 };
    if (state.matches >= MAX_MATCHES) end('capped');
    else later();
  };
  const finish = (frame: Frame) => {
    state = { ...state, looked: Math.max(state.looked, num(frame['files_searched'])) };
    // The server stops at the same cap and says so.
    end(frame['capped'] === true ? 'capped' : 'done');
  };
  const handle = (frame: unknown) => {
    if (finished || !isFrame(frame)) return;
    const type = str(frame['type']);
    if (type === 'search_start') {
      state = { ...state, phase: 'searching' };
      publish();
    } else if (type === 'scanning') {
      state = { ...state, looked: Math.max(state.looked, num(frame['files_searched'])), at: str(frame['file_path']) };
      later();
    } else if (type === 'match') add(frame);
    else if (type === 'search_complete' || type === 'no_files') finish(frame);
    else if (type === 'error') end('error', str(frame['message']));
    else if (type === 'auth_required') end('signedOut');
  };

  stopCurrent = stop;
  publish();
  socket = openSocket<unknown, unknown>('/search/ws', {
    retry: false,
    onOpen: () => {
      socket?.send({ pattern: query.pattern, search_text: query.text, search_mode: query.mode });
    },
    onMessage: handle,
    onClose: ({ code }) => end(code === SOCKET_AUTH_REFUSED ? 'signedOut' : 'error'),
  });
}
