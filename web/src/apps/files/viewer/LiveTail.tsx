// The end of a file, live (a log): the last lines, then each new line as it
// is written, through the old /stream/<path> socket. The server closes the
// socket after a few minutes whatever happens, so it reconnects by itself and
// joins the lines again without repeating them. A filter (error AND user42,
// "quoted text", OR) narrows the lines on the server.
import { useEffect, useRef, useState } from 'preact/hooks';
import { openSocket, type Socket } from '@engine';
import { Button, IconButton } from '@kit/button';
import { TextField } from '@kit/field';
import { useVirtualizer } from '@kit/list';
import { t } from '@lib/i18n';
import type { FileEntry } from '../data/types';
import { mergeBacklog, streamPath } from './text';

/** Lines asked for first. */
const BACKLOG = 1000;
/** Lines kept; older ones drop off the top. */
const KEEP = 50_000;
/** A reconnect's backlog arrives at once; lines within this long of opening are treated as backlog. */
const BACKLOG_WINDOW_MS = 400;
const LINE_HEIGHT = 20;

type Status = 'connecting' | 'live' | 'reconnecting' | 'stopped' | 'failed';

interface Frame {
  readonly type?: string;
  readonly data?: string;
  readonly message?: string;
}

export function LiveTail({ entry, onClose }: Readonly<{ entry: FileEntry; onClose: () => void }>) {
  const [lines, setLines] = useState<string[]>([]);
  const [status, setStatus] = useState<Status>('connecting');
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [applied, setApplied] = useState('');
  const [follow, setFollow] = useState(true);
  const [gaps, setGaps] = useState(0);
  const buffer = useRef<string[]>([]);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    buffer.current = [];
    setLines([]);
    let socket: Socket<unknown> | null = null;
    let stopped = false;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;

    const publish = () => {
      flushTimer = undefined;
      if (buffer.current.length > KEEP) buffer.current = buffer.current.slice(-KEEP);
      setLines([...buffer.current]);
    };
    const schedule = () => {
      flushTimer ??= setTimeout(publish, 100);
    };

    const connect = (again: boolean) => {
      const n = again ? Math.min(Math.max(buffer.current.length, 1), BACKLOG) : BACKLOG;
      const query = new URLSearchParams({ n: String(n) });
      if (applied) query.set('filter', applied);
      const backlog: string[] = [];
      let openedAt = 0;
      let joined = !again;
      const join = () => {
        if (joined) return;
        joined = true;
        const { added, gap } = mergeBacklog(buffer.current, backlog);
        if (gap) setGaps((count) => count + 1);
        buffer.current.push(...added);
        schedule();
      };
      socket = openSocket<Frame, unknown>(`/stream/${streamPath(entry.path)}?${query.toString()}`, {
        retry: false,
        onOpen: () => {
          openedAt = Date.now();
          failures = 0;
          setStatus('live');
          setError('');
          if (again) setTimeout(join, BACKLOG_WINDOW_MS);
        },
        onMessage: (frame) => {
          if (frame.type === 'error') {
            setError(frame.message ?? '');
            return;
          }
          if (frame.type !== 'line' || typeof frame.data !== 'string') return;
          if (!joined && Date.now() - openedAt < BACKLOG_WINDOW_MS) {
            backlog.push(frame.data);
            return;
          }
          join();
          buffer.current.push(frame.data);
          schedule();
        },
        onClose: (info) => {
          join();
          if (stopped) return;
          failures += 1;
          // Refused (signed out, not a file): don't keep trying.
          if (info.code === 1008 || info.code === 1003 || failures > 5) {
            setStatus('failed');
            setError(info.reason || t('files.tail.closed'));
            return;
          }
          setStatus('reconnecting');
          retryTimer = setTimeout(() => connect(true), Math.min(1000 * failures, 5000));
        },
      });
    };
    setStatus('connecting');
    connect(false);
    return () => {
      stopped = true;
      clearTimeout(flushTimer);
      clearTimeout(retryTimer);
      socket?.close();
    };
  }, [entry.path, applied]);

  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => LINE_HEIGHT,
    overscan: 30,
    initialRect: { width: 0, height: typeof window === 'undefined' ? 800 : window.innerHeight },
  });
  useEffect(() => {
    if (follow && lines.length) virtualizer.scrollToIndex(lines.length - 1, { align: 'end' });
  }, [lines.length, follow]);

  const statusText: Record<Status, string> = {
    connecting: t('files.tail.connecting'),
    live: t('files.tail.live'),
    reconnecting: t('files.tail.reconnecting'),
    stopped: t('files.tail.stopped'),
    failed: t('files.tail.failed'),
  };

  return (
    <div class="files-text files-tail">
      <form
        class="files-text-bar"
        onSubmit={(event) => {
          event.preventDefault();
          setApplied(filter.trim());
        }}
      >
        <TextField label={t('files.tail.filter')} hideLabel placeholder={t('files.tail.filterHint')} value={filter} onValue={setFilter} size="sm" icon="filter" class="files-text-find" />
        <Button type="submit" size="sm" variant="secondary">
          {t('files.tail.apply')}
        </Button>
        <span class={`files-tail-status files-tail-${status}`} role="status">
          {statusText[status]}
          {error ? ` · ${error}` : ''}
        </span>
        <span class="files-text-spacer" />
        <IconButton icon={follow ? 'pause' : 'play'} label={follow ? t('files.tail.pause') : t('files.tail.resume')} pressed={!follow} onClick={() => setFollow(!follow)} />
        <IconButton icon="x" label={t('files.tail.close')} onClick={onClose} />
      </form>
      {gaps > 0 ? <div class="files-stale">{t('files.tail.gap')}</div> : null}
      <div
        ref={scroller}
        class="files-text-lines files-text-wrap"
        tabIndex={0}
        role="log"
        aria-live="off"
        aria-label={t('files.tail.label', { name: entry.name })}
        onWheel={(event) => {
          if (event.deltaY < 0) setFollow(false);
        }}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 4) setFollow(true);
        }}
      >
        <div class="files-text-inner" style={{ height: `${virtualizer.getTotalSize()}px` }}>
          {virtualizer.getVirtualItems().map((row) => (
            <div key={row.key} data-index={row.index} ref={virtualizer.measureElement} class="files-line" style={{ transform: `translateY(${row.start}px)` }}>
              <span class="files-line-text">{lines[row.index] || '​'}</span>
            </div>
          ))}
        </div>
      </div>
      <div class="files-text-foot">{t('files.tail.count', { count: lines.length })}</div>
    </div>
  );
}
