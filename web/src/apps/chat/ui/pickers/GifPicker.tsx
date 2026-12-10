// The composer's GIF picker: KLIPY trending and search through the server
// (/api/chat/klipy), more as you scroll, and the "Powered by KLIPY" credit the
// old picker showed. GIFs hold still under reduced motion (and on "Pause GIFs")
// and play while pointed at or focused.
import type { JSX, TargetedKeyboardEvent } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { reducedMotion } from '@kit/motion';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { t } from '@shell';
import { chatApi } from '../../data/api';
import type { KlipyItem } from '../../data/types';
import { errorText, statusOf } from './errors';
import { ABOVE, finePointer, gridMove, isTypingKey, itemIndex, typeInto } from './grid-nav';
import { klipyMediaUrl } from './klipy';

export interface GifPickerProps {
  onPick: (item: KlipyItem) => void;
  /** Escape anywhere in the picker (once the search is empty). */
  onClose?: () => void;
  /** Shows "Upload a GIF" (the composer opens its file input). */
  onUpload?: () => void;
}

const COLS = 2;
const DEBOUNCE_MS = 250;
const FALLBACK_W = 200;
const FALLBACK_H = 112;

interface Shown {
  readonly item: KlipyItem;
  readonly src: string;
}

type Phase = 'loading' | 'ready' | 'error' | 'off';

interface Feed {
  readonly phase: Phase;
  readonly items: readonly Shown[];
  readonly next: number | null;
  readonly error: string;
  /** Loading the next page: idle, loading, or failed (with `error`). */
  readonly more: 'idle' | 'loading' | 'error';
}

const LOADING: Feed = { phase: 'loading', items: [], next: null, error: '', more: 'idle' };

function messageOf(error: unknown): string {
  return errorText(error, t('chat.picker.gifUnavailable'));
}

/** Items with an id and a KLIPY image, without ones already shown. */
function usable(results: readonly KlipyItem[], seen: readonly Shown[] = []): Shown[] {
  const ids = new Set(seen.map((s) => s.item.id));
  const out: Shown[] = [];
  for (const item of results) {
    const src = klipyMediaUrl(item.preview || item.url);
    if (!item.id || !src || ids.has(item.id)) continue;
    ids.add(item.id);
    out.push({ item, src });
  }
  return out;
}

function failed(error: unknown): Feed {
  if (statusOf(error) === 503) return { ...LOADING, phase: 'off' };
  return { ...LOADING, phase: 'error', error: messageOf(error) };
}

/** Draws the image's current frame on the canvas; false when it can't (not loaded, no 2D context). */
function freeze(img: HTMLImageElement | null, canvas: HTMLCanvasElement | null): boolean {
  if (!img || !canvas || !img.naturalWidth) return false;
  const context = canvas.getContext('2d');
  if (!context) return false;
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  try {
    context.drawImage(img, 0, 0);
    return true;
  } catch {
    return false;
  }
}

function GifThumb({ src, width, height, still }: Readonly<{ src: string; width: number; height: number; still: boolean }>): JSX.Element {
  const img = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'broken'>('loading');
  const [frozen, setFrozen] = useState(false);
  useEffect(() => {
    setFrozen(still && state === 'ready' && freeze(img.current, canvas.current));
  }, [still, state]);
  return (
    <span class="chat-gif-thumb" data-state={state}>
      <img
        ref={img}
        src={src}
        alt=""
        width={width}
        height={height}
        loading="lazy"
        decoding="async"
        class={frozen ? 'chat-gif-hidden' : undefined}
        onLoad={() => setState('ready')}
        onError={() => setState('broken')}
      />
      <canvas ref={canvas} aria-hidden="true" class={frozen ? undefined : 'chat-gif-hidden'} />
      {state === 'broken' ? <Icon name="image" size={24} class="chat-gif-broken" /> : null}
    </span>
  );
}

function useDebounced(value: string, ms: number): [string, (now: string) => void] {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return [settled, setSettled];
}

/** Trending or search results for `term`, with paging. */
function useKlipyFeed(term: string) {
  const [feed, setFeed] = useState<Feed>(LOADING);
  const [attempt, setAttempt] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    const own = new AbortController();
    controller.current = own;
    busy.current = false;
    setFeed(LOADING);
    chatApi.klipy(term, 0, own.signal).then(
      (page) => {
        if (!own.signal.aborted) setFeed({ ...LOADING, phase: 'ready', items: usable(page.results), next: page.next });
      },
      (error: unknown) => {
        if (!own.signal.aborted) setFeed(failed(error));
      },
    );
    return () => own.abort();
  }, [term, attempt]);

  const loadMore = async (): Promise<void> => {
    const own = controller.current;
    if (busy.current || feed.phase !== 'ready' || feed.next === null || !own) return;
    busy.current = true;
    setFeed((f) => ({ ...f, more: 'loading' }));
    try {
      const page = await chatApi.klipy(term, feed.next, own.signal);
      if (!own.signal.aborted) setFeed((f) => ({ ...f, items: [...f.items, ...usable(page.results, f.items)], next: page.next, more: 'idle' }));
    } catch (error) {
      if (!own.signal.aborted) setFeed((f) => ({ ...f, more: 'error', error: messageOf(error) }));
      throw error;
    } finally {
      if (controller.current === own) busy.current = false;
    }
  };

  return { feed, loadMore, retry: () => setAttempt((n) => n + 1) };
}

interface GridProps {
  readonly items: readonly Shown[];
  readonly current: number;
  readonly label: string;
  readonly paused: boolean;
  readonly gridRef: { current: HTMLDivElement | null };
  readonly onKeyDown: (event: TargetedKeyboardEvent<HTMLDivElement>) => void;
  readonly onPick: (item: KlipyItem) => void;
  readonly onFocusItem: (index: number) => void;
}

function GifGrid(props: GridProps): JSX.Element {
  const { items, current, label, paused, gridRef, onKeyDown, onPick, onFocusItem } = props;
  // The GIF under the pointer or focus plays even while paused.
  const [hot, setHot] = useState(-1);
  return (
    <div
      ref={gridRef}
      role="grid"
      aria-label={label}
      class="chat-gif-grid"
      onKeyDown={onKeyDown}
      onClick={(event) => {
        const shown = items[itemIndex(event.target)];
        if (shown) onPick(shown.item);
      }}
      onFocusIn={(event) => {
        const at = itemIndex(event.target);
        setHot(at);
        if (at >= 0) onFocusItem(at);
      }}
      onFocusOut={() => setHot(-1)}
      onPointerOver={(event) => setHot(itemIndex(event.target))}
      onPointerLeave={() => setHot(-1)}
    >
      {Array.from({ length: Math.ceil(items.length / COLS) }, (_, r) => (
        <div role="row" key={items[r * COLS]?.item.id} class="chat-gif-row">
          {items.slice(r * COLS, r * COLS + COLS).map((shown, c) => {
            const at = r * COLS + c;
            return (
              <div role="gridcell" key={shown.item.id} class="chat-gif-cell">
                <button
                  type="button"
                  class="chat-gif-item"
                  data-index={at}
                  tabIndex={at === current ? 0 : -1}
                  aria-label={shown.item.title || t('chat.picker.gifUntitled')}
                >
                  <GifThumb
                    src={shown.src}
                    width={shown.item.width ?? FALLBACK_W}
                    height={shown.item.height ?? FALLBACK_H}
                    still={paused && hot !== at}
                  />
                </button>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function GifState({ feed, term, onRetry }: Readonly<{ feed: Feed; term: string; onRetry: () => void }>): JSX.Element {
  if (feed.phase === 'off') return <EmptyState icon="image" title={t('chat.picker.gifOffTitle')} body={t('chat.picker.gifOffBody')} />;
  if (feed.phase === 'error') return <ErrorState title={t('chat.picker.gifErrorTitle')} body={feed.error} onRetry={onRetry} />;
  if (feed.phase === 'loading') {
    return (
      <div class="chat-picker-center">
        <Spinner label={t('chat.picker.gifLoading')} />
      </div>
    );
  }
  return <EmptyState icon="image" title={term ? t('chat.picker.gifNoMatch', { query: term }) : t('chat.picker.gifNone')} />;
}

/** "More GIFs" (busy while loading, "Try again" after a failure); scrolling near it loads too. */
function MoreGifs({ feed, onMore }: Readonly<{ feed: Feed; onMore: () => Promise<void> }>): JSX.Element {
  return (
    <>
      {feed.more === 'error' ? (
        <p role="alert" class="text-sm text-fg-error">
          {feed.error}
        </p>
      ) : null}
      {feed.next === null ? null : (
        <Button size="sm" variant="ghost" busy={feed.more === 'loading'} onClick={onMore}>
          {feed.more === 'error' ? t('core.action.retry') : t('chat.picker.gifMore')}
        </Button>
      )}
    </>
  );
}

function GifFooter({ paused, onPause, onUpload }: Readonly<{ paused: boolean; onPause: () => void; onUpload: (() => void) | undefined }>): JSX.Element {
  return (
    <div class="chat-gif-footer">
      {onUpload ? (
        <Button size="xs" variant="ghost" icon="upload" onClick={onUpload}>
          {t('chat.picker.gifUpload')}
        </Button>
      ) : null}
      <Button size="xs" variant="ghost" aria-pressed={paused} class={paused ? 'btn-active' : undefined} onClick={onPause}>
        {t('chat.picker.gifPause')}
      </Button>
      <a class="chat-gif-credit link link-hover" href="https://klipy.com/" target="_blank" rel="noopener noreferrer">
        {t('chat.picker.gifPoweredBy')}
        <Icon name="external-link" size={12} />
        <span class="sr-only">{t('chat.picker.newTab')}</span>
      </a>
    </div>
  );
}

export function GifPicker({ onPick, onClose, onUpload }: Readonly<GifPickerProps>): JSX.Element {
  const [query, setQuery] = useState('');
  const [term, setTerm] = useDebounced(query.trim(), DEBOUNCE_MS);
  const { feed, loadMore, retry } = useKlipyFeed(term);
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(reducedMotion);
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const more = useRef(loadMore);
  more.current = loadMore;

  const items = feed.items;
  const current = Math.min(active, Math.max(items.length - 1, 0));
  const searching = term !== '';

  useEffect(() => {
    if (finePointer()) search.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    setActive(0);
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [term]);

  // Next page when the end of the list scrolls near (48 px, as before).
  useEffect(() => {
    const end = sentinel.current;
    if (!end || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) more.current().catch(() => {});
      },
      { root: scroller.current, rootMargin: '0px 0px 48px 0px' },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [feed.phase, feed.next, feed.more]);

  const focusItem = (i: number) => {
    setActive(i);
    grid.current?.querySelector<HTMLElement>(`[data-index="${i}"]`)?.focus();
    if (i >= items.length - COLS) more.current().catch(() => {});
  };

  const onRootKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || !onClose) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  const onSearchKeyDown = (event: TargetedKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && items.length) {
      event.preventDefault();
      focusItem(current);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      setTerm(query.trim());
    }
  };

  const onGridKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    const at = itemIndex(event.target);
    if (at < 0) return;
    if (isTypingKey(event)) {
      event.preventDefault();
      typeInto(search.current, event.key, setQuery);
      return;
    }
    const next = gridMove(event.key, at, items.length, COLS, event.ctrlKey || event.metaKey);
    if (next === null) return;
    event.preventDefault();
    if (next === ABOVE) search.current?.focus();
    else focusItem(next);
  };

  return (
    <div class="chat-picker chat-gif" onKeyDown={onRootKeyDown}>
      <SearchField
        ref={search}
        label={t('chat.picker.gifSearch')}
        placeholder={t('chat.picker.gifSearchPlaceholder')}
        value={query}
        onValue={(value) => {
          setQuery(value);
          if (!value.trim()) setTerm('');
        }}
        onKeyDown={onSearchKeyDown}
        size="sm"
        autoComplete="off"
      />
      <div ref={scroller} class="chat-gif-scroll" aria-busy={feed.phase === 'loading' || feed.more === 'loading'}>
        {feed.phase === 'ready' && items.length ? (
          <>
            <GifGrid
              items={items}
              current={current}
              label={searching ? t('chat.picker.gifResults', { query: term }) : t('chat.picker.gifTrending')}
              paused={paused}
              gridRef={grid}
              onKeyDown={onGridKeyDown}
              onPick={onPick}
              onFocusItem={setActive}
            />
            <div ref={sentinel} class="chat-gif-more">
              <MoreGifs feed={feed} onMore={loadMore} />
            </div>
          </>
        ) : (
          <GifState feed={feed} term={term} onRetry={retry} />
        )}
      </div>
      <GifFooter paused={paused} onPause={() => setPaused((p) => !p)} onUpload={onUpload} />
    </div>
  );
}
