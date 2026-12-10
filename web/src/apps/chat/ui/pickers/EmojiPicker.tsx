// The composer's emoji picker: search, Recent and a tab per category, and skin
// tones (hold, right-click or Shift+Enter on an emoji marked with a dot). The
// catalog is the old page's, loaded on first open; its names are English.
import type { JSX, TargetedKeyboardEvent, TargetedMouseEvent, TargetedPointerEvent } from 'preact';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { SearchField } from '@kit/field';
import { arrowIndex } from '@kit/focus';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { type EmojiEntry, type EmojiGroup, loadEmojiGroups } from '@lib/legacy/chat/emoji-data';
import { t } from '@shell';
import {
  DEFAULT_RECENT,
  emojiIndex,
  entriesFor,
  groupIcon,
  groupLabel,
  RECENT_TAB,
  recentEmoji,
  rememberEmoji,
  searchEmoji,
  toneLabel,
} from './emoji';
import { ABOVE, finePointer, gridMove, isTypingKey, itemIndex, typeInto } from './grid-nav';

export interface EmojiPickerProps {
  /** The chosen emoji (a skin-tone variant when one was chosen). The picker stays open; close it here if wanted. */
  onPick: (emoji: string) => void;
  /** Escape anywhere in the picker (once the search is empty). */
  onClose?: () => void;
}

const COLS = 8;
const HOLD_MS = 450;
const HOLD_SLOP_PX = 10;

type KeyEvent<T extends HTMLElement> = TargetedKeyboardEvent<T>;

function rowsOf<T>(items: readonly T[], width: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += width) rows.push(items.slice(i, i + width));
  return rows;
}

function itemsFor(
  groups: readonly EmojiGroup[] | null,
  query: string,
  tab: string,
  recent: readonly string[],
  index: ReadonlyMap<string, EmojiEntry>,
): readonly EmojiEntry[] {
  if (!groups) return [];
  if (query.trim()) return searchEmoji(groups, query);
  if (tab === RECENT_TAB) return entriesFor(recent.length ? recent : DEFAULT_RECENT, index);
  return groups.find((g) => g.name === tab)?.items ?? [];
}

function useCatalog(): { groups: readonly EmojiGroup[] | null; failed: boolean; retry: () => void } {
  const [groups, setGroups] = useState<readonly EmojiGroup[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    loadEmojiGroups().then(
      (loaded) => {
        if (live) setGroups(loaded);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  return { groups, failed, retry: () => setAttempt((n) => n + 1) };
}

/** Long press on an emoji with skin tones: opens them, and swallows the click that follows. */
function useHold(onHold: (index: number) => void) {
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const held = useRef(false);
  const cancel = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => cancel, []);
  return {
    held,
    cancel,
    start: (index: number, event: PointerEvent) => {
      held.current = false;
      cancel();
      if (event.button !== 0) return;
      const timer = window.setTimeout(() => {
        press.current = null;
        held.current = true;
        onHold(index);
      }, HOLD_MS);
      press.current = { x: event.clientX, y: event.clientY, timer };
    },
    move: (event: PointerEvent) => {
      const p = press.current;
      if (p && Math.hypot(event.clientX - p.x, event.clientY - p.y) > HOLD_SLOP_PX) cancel();
    },
  };
}

interface GridProps {
  readonly items: readonly EmojiEntry[];
  readonly current: number;
  readonly label: string;
  readonly gridRef: { current: HTMLDivElement | null };
  readonly onKeyDown: (event: KeyEvent<HTMLDivElement>) => void;
  readonly onChoose: (index: number) => void;
  readonly onTones: (index: number) => boolean;
  readonly onPress: (index: number, event: PointerEvent) => void;
  readonly onMove: (event: PointerEvent) => void;
  readonly onRelease: () => void;
  readonly onHover: (index: number) => void;
  readonly onFocusItem: (index: number) => void;
}

function EmojiGrid(props: GridProps): JSX.Element {
  const { items, current, label, gridRef, onKeyDown, onChoose, onTones, onPress, onMove, onRelease, onHover, onFocusItem } = props;
  return (
    <div
      ref={gridRef}
      role="grid"
      aria-label={label}
      class="chat-emoji-grid"
      onKeyDown={onKeyDown}
      onClick={(event: TargetedMouseEvent<HTMLDivElement>) => onChoose(itemIndex(event.target))}
      onContextMenu={(event) => {
        if (onTones(itemIndex(event.target))) event.preventDefault();
      }}
      onPointerDown={(event: TargetedPointerEvent<HTMLDivElement>) => onPress(itemIndex(event.target), event)}
      onPointerMove={onMove}
      onPointerUp={onRelease}
      onPointerCancel={onRelease}
      onPointerOver={(event) => onHover(itemIndex(event.target))}
      onPointerLeave={() => {
        onHover(-1);
        onRelease();
      }}
      onFocusIn={(event) => onFocusItem(itemIndex(event.target))}
    >
      {rowsOf(items, COLS).map((row, r) => (
        <div role="row" key={row[0]?.emoji} class="chat-emoji-row">
          {row.map((entry, c) => {
            const at = r * COLS + c;
            const toned = entry.tones.length > 0;
            return (
              <div role="gridcell" key={entry.emoji} class="chat-emoji-cell">
                <button
                  type="button"
                  class="chat-emoji-item"
                  data-index={at}
                  data-tones={toned ? '' : undefined}
                  tabIndex={at === current ? 0 : -1}
                  aria-label={entry.name}
                  aria-keyshortcuts={toned ? 'Shift+Enter' : undefined}
                >
                  {entry.emoji}
                </button>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function EmojiState(props: Readonly<{ failed: boolean; loading: boolean; query: string; onRetry: () => void }>): JSX.Element {
  if (props.failed) return <ErrorState title={t('chat.picker.emojiLoadFailed')} onRetry={props.onRetry} />;
  if (props.loading) {
    return (
      <div class="chat-picker-center">
        <Spinner label={t('chat.picker.emojiLoading')} />
      </div>
    );
  }
  return <EmptyState icon="search" title={t('chat.picker.emojiNoMatch', { query: props.query.trim() })} />;
}

function ToneRow(
  props: Readonly<{
    entry: EmojiEntry;
    rowRef: { current: HTMLDivElement | null };
    onChoose: (emoji: string) => void;
    onClose: () => void;
  }>,
): JSX.Element {
  const { entry, rowRef, onChoose, onClose } = props;
  useEffect(() => {
    rowRef.current?.querySelector<HTMLElement>('button[data-tone]')?.focus();
  }, [entry]);
  const onKeyDown = (event: KeyEvent<HTMLDivElement>) => {
    const buttons = [...(rowRef.current?.querySelectorAll<HTMLElement>('button[data-tone]') ?? [])];
    const next = arrowIndex(event.key, buttons.indexOf(event.target as HTMLElement), buttons.length, 'horizontal');
    if (next === null) return;
    event.preventDefault();
    buttons[next]?.focus();
  };
  return (
    <div
      ref={rowRef}
      role="group"
      aria-label={t('chat.picker.emojiTonesFor', { name: entry.name })}
      class="chat-emoji-tones"
      onKeyDown={onKeyDown}
    >
      {[entry.emoji, ...entry.tones].map((emoji, k) => (
        <button
          key={emoji}
          type="button"
          class="chat-emoji-item"
          data-tone={k}
          aria-label={toneLabel(entry.name, k - 1)}
          onClick={() => onChoose(emoji)}
        >
          {emoji}
        </button>
      ))}
      <IconButton icon="x" size="xs" label={t('chat.picker.emojiTonesClose')} class="ms-auto" onClick={onClose} />
    </div>
  );
}

/** What the pointer or focus is on, larger, with its name (sighted feedback; buttons carry their own names). */
function PreviewBar({ entry }: Readonly<{ entry: EmojiEntry | undefined }>): JSX.Element {
  return (
    <div class="chat-emoji-preview" aria-hidden="true">
      {entry ? (
        <>
          <span class="chat-emoji-preview-glyph">{entry.emoji}</span>
          <span class="min-w-0 flex-1 truncate">{entry.name}</span>
          {entry.tones.length ? <span class="chat-emoji-hint">{t('chat.picker.emojiToneHint')}</span> : null}
        </>
      ) : null}
    </div>
  );
}

function CategoryTabs(
  props: Readonly<{
    ids: string;
    tabs: readonly string[];
    current: string;
    listRef: { current: HTMLDivElement | null };
    onSelect: (name: string) => void;
    onKeyDown: (event: KeyEvent<HTMLButtonElement>, at: number) => void;
  }>,
): JSX.Element {
  const { ids, tabs, current, listRef, onSelect, onKeyDown } = props;
  return (
    <div ref={listRef} role="tablist" aria-label={t('chat.picker.emojiCategories')} class="chat-emoji-tabs">
      {tabs.map((name, at) => {
        const selected = name === current;
        return (
          <button
            key={name}
            type="button"
            role="tab"
            id={`${ids}-tab-${at}`}
            aria-selected={selected}
            aria-controls={`${ids}-panel`}
            aria-label={groupLabel(name)}
            title={groupLabel(name)}
            tabIndex={selected ? 0 : -1}
            class="chat-emoji-tab"
            onClick={() => onSelect(name)}
            onKeyDown={(event) => onKeyDown(event, at)}
          >
            <span aria-hidden="true">{groupIcon(name)}</span>
          </button>
        );
      })}
    </div>
  );
}

export function EmojiPicker({ onPick, onClose }: Readonly<EmojiPickerProps>): JSX.Element {
  const { groups, failed, retry } = useCatalog();
  const [recent] = useState(recentEmoji);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState(() => (recent.length ? RECENT_TAB : ''));
  const [active, setActive] = useState(0);
  const [tones, setTones] = useState<number | null>(null);
  const [hover, setHover] = useState(-1);
  const ids = useId();
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const tabList = useRef<HTMLDivElement>(null);
  const toneRow = useRef<HTMLDivElement>(null);

  const index = useMemo(() => emojiIndex(groups ?? []), [groups]);
  const tabs = useMemo(() => [RECENT_TAB, ...(groups ?? []).map((g) => g.name)], [groups]);
  const currentTab = tab || (groups?.[0]?.name ?? RECENT_TAB);
  const searching = query.trim() !== '';
  const items = useMemo(() => itemsFor(groups, query, currentTab, recent, index), [groups, query, currentTab, recent, index]);
  const current = Math.min(active, Math.max(items.length - 1, 0));
  const toneEntry = tones === null ? undefined : items[tones];

  useEffect(() => {
    if (finePointer()) search.current?.focus({ preventScroll: true });
  }, []);

  // A new list starts at its first item (a layout effect, so it never lands after a key press).
  useLayoutEffect(() => {
    setActive(0);
    setTones(null);
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [query, currentTab]);

  const openTones = (i: number): boolean => {
    if (!items[i]?.tones.length) return false;
    setActive(i);
    setTones(i);
    return true;
  };
  const hold = useHold((i) => openTones(i));

  const focusItem = (i: number) => {
    setActive(i);
    grid.current?.querySelector<HTMLElement>(`[data-index="${i}"]`)?.focus();
  };
  const focusTab = () => tabList.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
  const focusAbove = () => (searching ? search.current?.focus() : focusTab());
  const choose = (emoji: string) => {
    rememberEmoji(emoji);
    setTones(null);
    onPick(emoji);
  };
  const closeTones = () => {
    const at = tones;
    setTones(null);
    if (at !== null) focusItem(at);
  };

  const onRootKeyDown = (event: KeyEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || !(toneEntry || onClose)) return;
    event.preventDefault();
    event.stopPropagation();
    if (toneEntry) closeTones();
    else onClose?.();
  };

  const onSearchKeyDown = (event: KeyEvent<HTMLInputElement>) => {
    const first = items[0];
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (searching) focusItem(current);
      else focusTab();
    } else if (event.key === 'Enter' && searching && first) {
      event.preventDefault();
      choose(first.emoji);
    }
  };

  const onTabKeyDown = (event: KeyEvent<HTMLButtonElement>, at: number) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusItem(current);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      search.current?.focus();
      return;
    }
    const next = arrowIndex(event.key, at, tabs.length, 'horizontal');
    const name = next === null ? undefined : tabs[next];
    if (name === undefined) return;
    event.preventDefault();
    setTab(name);
    tabList.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next ?? 0]?.focus();
  };

  const onGridKeyDown = (event: KeyEvent<HTMLDivElement>) => {
    const at = itemIndex(event.target);
    if (at < 0) return;
    if (event.key === 'Enter' && event.shiftKey) {
      if (openTones(at)) event.preventDefault();
      return;
    }
    if (isTypingKey(event)) {
      event.preventDefault();
      typeInto(search.current, event.key, setQuery);
      return;
    }
    const next = gridMove(event.key, at, items.length, COLS, event.ctrlKey || event.metaKey);
    if (next === null) return;
    event.preventDefault();
    if (next === ABOVE) focusAbove();
    else focusItem(next);
  };

  const onChoose = (i: number) => {
    const entry = items[i];
    if (!entry) return;
    if (hold.held.current) hold.held.current = false;
    else choose(entry.emoji);
  };

  const onPress = (i: number, event: PointerEvent) => {
    if (items[i]?.tones.length) hold.start(i, event);
    else hold.held.current = false;
  };

  const label = searching ? t('chat.picker.emojiResults') : groupLabel(currentTab);
  const ready = !failed && groups !== null && items.length > 0;

  return (
    <div class="chat-picker chat-emoji" onKeyDown={onRootKeyDown}>
      <SearchField
        ref={search}
        label={t('chat.picker.emojiSearch')}
        placeholder={t('chat.picker.emojiSearch')}
        value={query}
        onValue={setQuery}
        onKeyDown={onSearchKeyDown}
        size="sm"
        autoComplete="off"
        spellcheck={false}
      />
      {searching ? (
        <></>
      ) : (
        <CategoryTabs ids={ids} tabs={tabs} current={currentTab} listRef={tabList} onSelect={setTab} onKeyDown={onTabKeyDown} />
      )}
      <div
        ref={scroller}
        id={`${ids}-panel`}
        role={searching ? 'region' : 'tabpanel'}
        aria-label={searching ? label : undefined}
        aria-labelledby={searching ? undefined : `${ids}-tab-${tabs.indexOf(currentTab)}`}
        class="chat-emoji-scroll"
      >
        {ready ? (
          <EmojiGrid
            items={items}
            current={current}
            label={label}
            gridRef={grid}
            onKeyDown={onGridKeyDown}
            onChoose={onChoose}
            onTones={openTones}
            onPress={onPress}
            onMove={hold.move}
            onRelease={hold.cancel}
            onHover={setHover}
            onFocusItem={(i) => {
              if (i >= 0) setActive(i);
            }}
          />
        ) : (
          <EmojiState failed={failed} loading={!groups} query={query} onRetry={retry} />
        )}
      </div>
      {toneEntry ? (
        <ToneRow entry={toneEntry} rowRef={toneRow} onChoose={choose} onClose={closeTones} />
      ) : (
        <PreviewBar entry={items[hover >= 0 ? hover : current]} />
      )}
    </div>
  );
}
