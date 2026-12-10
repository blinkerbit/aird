// A text file: every line (only those on screen are drawn), with line
// numbers, wrapping, find with highlights, go to line, a choice of encoding,
// copy, and the old viewer's ?start_line=&end_line= links. Big files ask
// first; the biggest offer the live tail instead of loading.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { SearchField, Select } from '@kit/field';
import { promptDialog } from '@kit/dialog';
import { useVirtualizer } from '@kit/list';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { useSetting } from '@shell';
import { EDIT_MAX_BYTES, failureOf, readBytes } from '../data/api';
import { explain } from '../data/ops';
import type { FileEntry } from '../data/types';
import { ENCODINGS, decode, findMatches, highlight, lineRange, looksBinary, splitLines, type Encoding } from './text';

/** Read without asking up to this size. */
const AUTO_BYTES = 5 * 1024 * 1024;
const LINE_HEIGHT = 20;

type Load = { readonly state: 'ask' } | { readonly state: 'loading'; readonly loaded: number } | { readonly state: 'failed'; readonly error: string } | { readonly state: 'ready'; readonly bytes: ArrayBuffer };

export interface TextViewProps {
  readonly entry: FileEntry;
  readonly query: Readonly<Record<string, string | undefined>>;
  /** Show the end of the file live instead. */
  readonly onFollow: () => void;
  /** The file isn't text after all: show the "no preview" view. */
  readonly onBinary: () => void;
}

function useBytes(entry: FileEntry): [Load, () => void] {
  const [load, setLoad] = useState<Load>(entry.size > AUTO_BYTES ? { state: 'ask' } : { state: 'loading', loaded: 0 });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (load.state !== 'loading') return undefined;
    const abort = new AbortController();
    readBytes(entry.path, { signal: abort.signal, onProgress: (loaded) => setLoad({ state: 'loading', loaded }) })
      .then((bytes) => setLoad({ state: 'ready', bytes }))
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setLoad({ state: 'failed', error: explain(failureOf(error)) });
      });
    return () => abort.abort();
  }, [entry.path, entry.modified, round, load.state === 'loading']);
  return [load, () => {
    setLoad({ state: 'loading', loaded: 0 });
    setRound((value) => value + 1);
  }];
}

/** Before the text is in: the question about a big file, progress, or the failure. */
function LoadNotice({ load, entry, onFollow, reload }: Readonly<{ load: Exclude<Load, { state: 'ready' }>; entry: FileEntry; onFollow: () => void; reload: () => void }>) {
  if (load.state === 'loading') return <Spinner label={load.loaded ? t('files.text.loadingSize', { size: formatSize(load.loaded) }) : t('files.text.loading')} />;
  if (load.state === 'failed') return <ErrorState title={t('files.text.failed')} body={load.error} onRetry={reload} />;
  const tooBig = entry.size > EDIT_MAX_BYTES;
  return (
    <EmptyState
      icon="file-text"
      title={t('files.text.bigTitle', { size: formatSize(entry.size) })}
      body={tooBig ? t('files.text.tooBig') : t('files.text.bigBody')}
      action={
        <span class="files-empty-actions">
          <Button size="sm" variant="primary" icon="scroll-text" onClick={onFollow}>
            {t('files.text.follow')}
          </Button>
          {tooBig ? null : (
            <Button size="sm" onClick={reload}>
              {t('files.text.loadAll')}
            </Button>
          )}
        </span>
      }
    />
  );
}

interface FindState {
  readonly needle: string;
  readonly setNeedle: (value: string) => void;
  readonly count: number;
  readonly current: number;
  readonly step: (by: 1 | -1) => void;
}

/** Find, its count and previous/next; Enter and Shift+Enter in the field step through the matches. */
function FindBar({ needle, setNeedle, count, current, step }: FindState) {
  return (
    <span
      class="files-text-findbar"
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || !count) return;
        event.preventDefault();
        step(event.shiftKey ? -1 : 1);
      }}
    >
      <SearchField label={t('files.text.find')} placeholder={t('files.text.find')} value={needle} onValue={setNeedle} size="sm" class="files-text-find" />
      {needle.trim() ? (
        <span class="files-text-hits" aria-live="polite">
          {count ? t('files.text.hit', { at: current + 1, count }) : t('files.text.noHits')}
        </span>
      ) : null}
      {count > 1 ? (
        <>
          <IconButton icon="chevron-up" label={t('files.text.prevHit')} shortcut="Shift+Enter" onClick={() => step(-1)} />
          <IconButton icon="chevron-down" label={t('files.text.nextHit')} shortcut="Enter" onClick={() => step(1)} />
        </>
      ) : null}
    </span>
  );
}

interface LineProps {
  readonly text: string;
  readonly index: number;
  readonly start: number;
  readonly needle: string;
  readonly numbers: boolean;
  readonly inRange: boolean;
  readonly hit: boolean;
  readonly measure: (node: HTMLElement | null) => void;
}

function Line({ text, index, start, needle, numbers, inRange, hit, measure }: LineProps) {
  const classes = ['files-line', inRange ? 'files-line-range' : '', hit ? 'files-line-hit' : ''].filter(Boolean).join(' ');
  return (
    <div data-index={index} ref={measure} class={classes} style={{ transform: `translateY(${start}px)` }}>
      {numbers ? (
        <span class="files-line-no" aria-hidden="true">
          {index + 1}
        </span>
      ) : null}
      <span class="files-line-text">
        {highlight(text, needle).map((part, at) => (part.hit ? <mark key={at}>{part.text}</mark> : part.text))}
        {text ? null : '\u200b'}
      </span>
    </div>
  );
}

export function TextView({ entry, query, onFollow, onBinary }: Readonly<TextViewProps>) {
  const [load, reload] = useBytes(entry);
  const [encoding, setEncoding] = useState<Encoding>('utf-8');
  const [wrapSetting, setWrap] = useSetting<boolean | undefined>('files.wrap');
  const [numbersSetting, setNumbers] = useSetting<boolean | undefined>('files.lineNumbers');
  const wrap = wrapSetting === true;
  const numbers = numbersSetting !== false;
  const [needle, setNeedle] = useState('');
  const [current, setCurrent] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);

  const binary = load.state === 'ready' && encoding === 'utf-8' && looksBinary(load.bytes);
  const lines = useMemo(() => (load.state === 'ready' && !binary ? splitLines(decode(load.bytes, encoding)) : []), [load, encoding, binary]);
  const find = needle.trim();
  const matches = useMemo(() => findMatches(lines, find), [lines, find]);
  const range = useMemo(() => lineRange(query['start_line'], query['end_line'], lines.length), [query['start_line'], query['end_line'], lines.length]);
  useEffect(() => {
    if (binary) onBinary();
  }, [binary]);

  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => LINE_HEIGHT,
    overscan: 20,
    initialRect: { width: 0, height: typeof window === 'undefined' ? 800 : window.innerHeight },
  });
  useEffect(() => virtualizer.measure(), [wrap, numbers, lines]);
  // An old link's line range: scroll to its first line once the text is in.
  useEffect(() => {
    if (range) virtualizer.scrollToIndex(range.first - 1, { align: 'start' });
  }, [range?.first, lines.length > 0]);
  useEffect(() => {
    setCurrent(0);
    if (matches[0]) virtualizer.scrollToIndex(matches[0].line, { align: 'center' });
  }, [matches]);

  if (load.state !== 'ready') return <LoadNotice load={load} entry={entry} onFollow={onFollow} reload={reload} />;
  if (binary) return null;

  const step = (by: 1 | -1) => {
    const index = (current + by + matches.length) % matches.length;
    const match = matches[index];
    if (!match) return;
    setCurrent(index);
    virtualizer.scrollToIndex(match.line, { align: 'center' });
  };

  const askLine = async () => {
    const value = await promptDialog({
      title: t('files.text.goTo'),
      label: t('files.text.goToLabel', { count: lines.length }),
      confirmLabel: t('files.text.go'),
      validate: (text) => {
        const number = Number.parseInt(text, 10);
        return Number.isFinite(number) && number >= 1 && number <= lines.length ? null : t('files.text.goToInvalid', { count: lines.length });
      },
    });
    if (value !== null) virtualizer.scrollToIndex(Number.parseInt(value, 10) - 1, { align: 'center' });
  };

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      toast({ message: t('files.text.copied', { count: lines.length }), tone: 'success' });
    } catch {
      toast({ message: t('files.text.copyFailed'), tone: 'error' });
    }
  };

  const hitLine = matches[current]?.line ?? -1;
  const gutter = String(lines.length).length;
  return (
    <div class="files-text">
      <div class="files-text-bar" role="toolbar" aria-label={t('files.text.tools')}>
        <FindBar needle={needle} setNeedle={setNeedle} count={matches.length} current={current} step={step} />
        <span class="files-text-spacer" />
        <IconButton icon="list-ordered" label={t('files.text.goTo')} shortcut="Ctrl+G" onClick={() => void askLine()} />
        <IconButton icon="wrap-text" label={t('files.text.wrap')} pressed={wrap} onClick={() => setWrap(!wrap)} />
        <IconButton icon="hash" label={t('files.text.numbers')} pressed={numbers} onClick={() => setNumbers(!numbers)} />
        <Select label={t('files.text.encoding')} hideLabel size="sm" value={encoding} onChange={setEncoding} options={ENCODINGS.map((value) => ({ value, label: value.toUpperCase() }))} />
        <IconButton icon="copy" label={t('files.text.copy')} onClick={() => void copyAll()} />
        <IconButton icon="scroll-text" label={t('files.text.follow')} onClick={onFollow} />
      </div>
      {lines.length ? (
        <div
          ref={scroller}
          class={wrap ? 'files-text-lines files-text-wrap' : 'files-text-lines'}
          tabIndex={0}
          role="document"
          aria-label={t('files.text.content', { name: entry.name })}
          style={{ '--files-gutter': `${gutter + 1}ch` }}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'g') {
              event.preventDefault();
              void askLine();
            }
          }}
        >
          <div class="files-text-inner" style={{ height: `${virtualizer.getTotalSize()}px` }}>
            {virtualizer.getVirtualItems().map((row) => (
              <Line
                key={row.key}
                text={lines[row.index] ?? ''}
                index={row.index}
                start={row.start}
                needle={find}
                numbers={numbers}
                inRange={range !== null && row.index + 1 >= range.first && row.index + 1 <= range.last}
                hit={hitLine === row.index}
                measure={virtualizer.measureElement}
              />
            ))}
          </div>
        </div>
      ) : (
        <EmptyState icon="file-text" title={t('files.text.empty')} />
      )}
      <div class="files-text-foot">{t('files.text.lines', { count: lines.length, size: formatSize(entry.size) })}</div>
    </div>
  );
}
