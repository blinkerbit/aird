// Suggestions while typing a reference: the list drops in under the caret,
// the highlighted row slides as you arrow up and down, and screen readers hear
// each row. Enter (or Tab) picks only once part of a name is typed or the
// arrows were used, so a message that is just "!!" or "//" sends as text. Esc
// or "Keep as text" keeps what was typed.
//
// useRefSuggest is the headless part any editor can drive (chat's rich box
// does); useRefInput (./input) drives it for a <textarea>:
//
//   const suggest = useRefSuggest({ trigger, anchor, onPick: (option, trigger) => insert(option, trigger) });
//   onKeyDown: if (suggest.onKey(event)) event.preventDefault();
//   render: {suggest.ui}
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { RefKind, RefOption } from '@contracts/refs';
import { t } from '@lib/i18n';
import { rankOptions } from '@lib/refs/frecency';
import type { RefTrigger } from '@lib/refs/parse';
import { KIND_ICONS, kindDef, kindDefNow } from '@lib/refs/registry';
import { Avatar } from '../avatar';
import { cx } from '../cx';
import { Icon } from '../icons';
import { moveActive, OptionList, optionId, type OptionSection } from '../options';
import { Popover, type Anchor } from '../popover';
import { Spinner } from '../states';
import { kindName } from './labels';

/** Results per kind. */
export const SUGGEST_LIMIT = 8;
const DEBOUNCE_MS = 120;

/** The kinds a trigger suggests: '@' mixes contacts in with people. */
export function kindsForTrigger(trigger: Pick<RefTrigger, 'kind'>, allowed?: readonly RefKind[]): RefKind[] {
  const kinds: RefKind[] = trigger.kind === 'person' ? ['person', 'contact'] : [trigger.kind];
  return allowed ? kinds.filter((kind) => allowed.includes(kind)) : kinds;
}

/** Characters typed after '$$' before lines are searched too (as the lines' own search needs). */
const LINE_WORDS_MIN = 2;

/**
 * What a typed trigger suggests: as {@link kindsForTrigger}, and '$$' with words also finds lines
 * in any list ('$$bunny' offers the line "Hello, I am the bugs bunny"), so one line can be named in a
 * chat without knowing its list's short name. '$$' alone still shows recent lists, and '$$<list>/'
 * still scopes to that list's lines.
 */
export function suggestKinds(trigger: Pick<RefTrigger, 'kind' | 'query'>, allowed?: readonly RefKind[]): RefKind[] {
  const kinds = kindsForTrigger(trigger, allowed);
  const words = trigger.query.trim().length >= LINE_WORDS_MIN;
  return trigger.kind === 'list' && words && (!allowed || allowed.includes('line')) ? [...kinds, 'line'] : kinds;
}

export function optionKey(option: RefOption): string {
  return `${option.kind}:${option.accountId ?? ''}:${option.id}`;
}

function emailOf(option: RefOption): string {
  return (option.avatar?.email ?? '').toLowerCase();
}

export interface RefSearchState {
  readonly sections: readonly OptionSection<RefOption>[];
  readonly options: readonly RefOption[];
  readonly busy: boolean;
  readonly failed: boolean;
}

const IDLE: RefSearchState = { sections: [], options: [], busy: false, failed: false };

/**
 * Ask each kind's search, most used first within each kind. People and
 * contacts with the same address show once (the person). An empty query asks
 * for recent items. `list` scopes a line search to one list ('slug/query').
 */
export function useRefSearch(kinds: readonly RefKind[], query: string, enabled: boolean, list?: string, limit = SUGGEST_LIMIT): RefSearchState {
  const [state, setState] = useState<RefSearchState & { key: string }>({ ...IDLE, key: '' });
  const key = `${kinds.join(',')}\n${list ?? ''}\n${query}`;
  useEffect(() => {
    if (!enabled || !kinds.length) {
      setState({ ...IDLE, key });
      return;
    }
    const abort = new AbortController();
    setState((was) => ({ ...was, busy: true, failed: false, key }));
    const timer = setTimeout(
      () => {
        const text = list !== undefined ? `${list}/${query}` : query;
        const found = new Map<RefKind, readonly RefOption[]>();
        let failures = 0;
        void Promise.all(
          kinds.map(async (kind) => {
            try {
              const def = await kindDef(kind);
              if (!def) return;
              const options = await def.search(text, { limit, signal: abort.signal });
              found.set(kind, rankOptions(options.filter((option) => option.kind === kind || (kind === 'person' && option.kind === 'contact'))));
            } catch {
              failures += 1;
            }
          }),
        ).then(() => {
          if (abort.signal.aborted) return;
          const people = new Set((found.get('person') ?? []).map(emailOf).filter(Boolean));
          const sections: OptionSection<RefOption>[] = [];
          for (const kind of kinds) {
            let items = found.get(kind) ?? [];
            if (kind === 'contact') items = items.filter((option) => !people.has(emailOf(option)));
            if (!items.length) continue;
            const heading = kinds.length > 1 && kind !== 'contact' ? kindName(kind, kindDefNow(kind)) : null;
            sections.push({ key: kind, heading: query ? heading : (heading ?? t('core.refs.suggest.recent')), items: items.slice(0, limit) });
          }
          setState({ sections, options: sections.flatMap((section) => section.items), busy: false, failed: failures > 0 && failures === kinds.length, key });
        });
      },
      query ? DEBOUNCE_MS : 0,
    );
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [key, enabled]);
  return state.key === key ? state : { ...IDLE, busy: enabled && kinds.length > 0 };
}

export function RefOptionRow({ option, showKind = false }: { readonly option: RefOption; readonly showKind?: boolean }) {
  const def = kindDefNow(option.kind);
  return (
    <>
      {option.avatar ? <Avatar person={option.avatar} size={24} label="" /> : <Icon name={option.icon ?? def?.icon ?? KIND_ICONS[option.kind]} size={16} class="kit-ref-option-icon" />}
      <span class="min-w-0 flex-1">
        <span class="block truncate">{option.title}</span>
        {option.subtitle ? <span class="block truncate text-xs text-fg-muted">{option.subtitle}</span> : null}
      </span>
      {showKind ? <span class="kit-ref-option-kind">{kindName(option.kind, def)}</span> : null}
      {option.personal ? <Icon name="lock" size={12} class="kit-ref-option-personal" label={t('core.refs.personal')} /> : null}
    </>
  );
}

/** A box that keeps the list's highlight under the active row, sliding as it moves. */
export function useSlidingHighlight(listId: string, active: number, deps: readonly unknown[]): { box: { current: HTMLDivElement | null }; mark: { current: HTMLSpanElement | null } } {
  const box = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const container = box.current;
    const highlight = mark.current;
    if (!container || !highlight) return;
    const option = document.getElementById(optionId(listId, active));
    if (!option) {
      highlight.style.opacity = '0';
      return;
    }
    const outer = container.getBoundingClientRect();
    const rect = option.getBoundingClientRect();
    highlight.style.opacity = '1';
    highlight.style.height = `${rect.height}px`;
    highlight.style.transform = `translateY(${rect.top - outer.top}px)`;
  }, [listId, active, ...deps]);
  return { box, mark };
}

export interface RefSuggestListProps {
  readonly id: string;
  readonly anchor: Anchor | null;
  readonly open: boolean;
  readonly sections: readonly OptionSection<RefOption>[];
  readonly active: number;
  readonly query: string;
  readonly busy?: boolean;
  readonly failed?: boolean;
  /** A pick is being turned into its short name. */
  readonly picking?: boolean;
  readonly onActive: (index: number) => void;
  readonly onPick: (option: RefOption) => void;
  readonly onKeepText: () => void;
  readonly onClose: () => void;
}

/** The suggestions under the caret. Focus stays in the text box. */
export function RefSuggestList(props: RefSuggestListProps) {
  const { id, anchor, open, sections, active, query, busy = false, failed = false, picking = false, onActive, onPick, onKeepText, onClose } = props;
  const total = sections.reduce((sum, section) => sum + section.items.length, 0);
  const multi = new Set(sections.flatMap((section) => section.items.map((item) => item.kind))).size > 1;
  const { box, mark } = useSlidingHighlight(id, active, [sections, open]);
  let status: ComponentChildren = null;
  if (failed && !total) status = <div class="kit-picker-empty text-fg-error" role="alert">{t('core.picker.failed')}</div>;
  else if (!total && busy) status = <div class="kit-picker-empty">{t('core.state.searching')}</div>;
  else if (!total && query) status = <div class="kit-picker-empty">{t('core.picker.noMatches')}</div>;
  return (
    <Popover anchor={anchor} open={open} onClose={onClose} placement="bottom-start" gap={4} class="kit-ref-suggest" label={t('core.refs.suggest.label')}>
      <div ref={box} class={cx('kit-ref-suggest-list', picking && 'kit-ref-suggest-picking')} aria-busy={picking || busy}>
        <span ref={mark} class="kit-ref-suggest-highlight" aria-hidden="true" />
        <OptionList<RefOption>
          id={id}
          label={t('core.refs.suggest.label')}
          sections={sections}
          active={active}
          itemKey={optionKey}
          render={(option) => <RefOptionRow option={option} showKind={multi && sections.length === 1} />}
          onActive={onActive}
          onPick={onPick}
          busy={busy}
          status={status}
        />
      </div>
      <div class="kit-ref-suggest-foot">
        {picking ? <Spinner size="xs" /> : null}
        <button
          type="button"
          class="kit-ref-keep"
          // Keep focus (and the caret) in the text box.
          onPointerDown={(event) => event.preventDefault()}
          onClick={onKeepText}
        >
          {t('core.refs.suggest.keepText')}
          <kbd class="kit-menu-shortcut">Esc</kbd>
        </button>
      </div>
    </Popover>
  );
}

export interface RefSuggestOptions {
  /** What is being typed at the caret (triggerAt), or null. */
  readonly trigger: RefTrigger | null;
  /** Where the list shows (caretAnchor for a textarea). */
  readonly anchor: Anchor | null;
  /** Only these kinds here (default: every kind the person has). */
  readonly kinds?: readonly RefKind[];
  /** While an input method is composing a word, nothing shows (it waits for the word). */
  readonly composing?: boolean;
  /** Put the picked option into the text. May be async (minting a short name). */
  readonly onPick: (option: RefOption, trigger: RefTrigger) => void | Promise<void>;
  /** Esc or "Keep as text". */
  readonly onDismiss?: (trigger: RefTrigger) => void;
}

export interface RefSuggest {
  readonly open: boolean;
  /** The listbox's id (aria-controls) and the active option's (aria-activedescendant). */
  readonly listId: string;
  readonly activeId: string | undefined;
  /** Whether Enter would pick now. */
  readonly armed: boolean;
  /** Draw it anywhere: the list goes into a layer; the spoken status stays in place. */
  readonly ui: ComponentChildren;
  /** Handle a key in the text box; true when it was used (call preventDefault then). */
  readonly onKey: (event: KeyboardEvent) => boolean;
  /** Close until the next trigger. */
  readonly dismiss: () => void;
}

/** What a screen reader hears as the list changes: the active row once the arrows are used, else how many there are. */
function spokenText(active: RefOption | undefined, count: number): string {
  if (active) return active.subtitle ? `${active.title}, ${active.subtitle}` : active.title;
  return count ? t('core.refs.suggest.count', { count }) : '';
}

function triggerKey(trigger: RefTrigger | null): string {
  return trigger ? `${trigger.start}:${trigger.kind}:${trigger.list ?? ''}` : '';
}

export function useRefSuggest(options: RefSuggestOptions): RefSuggest {
  const { trigger, anchor, kinds: allowed, composing = false, onPick, onDismiss } = options;
  const listId = useId();
  const word = triggerKey(trigger);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [arrowed, setArrowed] = useState(false);
  const [picking, setPicking] = useState(false);
  const [closedOutside, setClosedOutside] = useState<string | null>(null);
  const kinds = trigger ? suggestKinds(trigger, allowed) : [];
  const enabled = !!trigger && !composing && dismissed !== word && kinds.length > 0;
  const search = useRefSearch(kinds, trigger?.query ?? '', enabled, trigger?.kind === 'line' ? trigger.list : undefined);
  const count = search.options.length;
  const query = trigger?.query ?? '';

  // A new word starts fresh: first row, no arrows used yet.
  useEffect(() => {
    setActive(0);
    setArrowed(false);
    setClosedOutside(null);
    if (!trigger) setDismissed(null);
  }, [word]);
  useEffect(() => {
    setActive((at) => (at < count ? at : 0));
  }, [count, query]);

  // The sign alone shows recent items, and nothing when there are none; a typed name also shows "No matches".
  const open = enabled && closedOutside !== `${word}:${query}` && (count > 0 || query !== '');
  const armed = query !== '' || arrowed;
  const latest = useRef({ trigger, onPick, onDismiss });
  latest.current = { trigger, onPick, onDismiss };

  const pick = (option: RefOption) => {
    const now = latest.current.trigger;
    if (!now || picking) return;
    setPicking(true);
    void Promise.resolve(latest.current.onPick(option, now)).finally(() => {
      setPicking(false);
      setDismissed(triggerKey(now));
    });
  };
  const dismiss = () => {
    const now = latest.current.trigger;
    if (!now) return;
    setDismissed(triggerKey(now));
    latest.current.onDismiss?.(now);
  };

  const onKey = (event: KeyboardEvent): boolean => {
    if (!open || event.isComposing || composing || event.altKey || event.ctrlKey || event.metaKey) return false;
    const moved = moveActive(event.key, active, count);
    if (moved !== null) {
      setActive(moved);
      setArrowed(true);
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      const option = search.options[active];
      if (!armed || !option) return false;
      pick(option);
      return true;
    }
    if (event.key === 'Escape') {
      dismiss();
      return true;
    }
    return false;
  };

  const activeOption = open ? search.options[active] : undefined;
  const heard = arrowed ? activeOption : undefined;
  const spoken = open ? spokenText(heard, count) : '';
  const ui = (
    <>
      <span class="sr-only" aria-live="polite">
        {spoken}
      </span>
      <RefSuggestList
        id={listId}
        anchor={anchor}
        open={open}
        sections={search.sections}
        active={active}
        query={query}
        busy={search.busy}
        failed={search.failed}
        picking={picking}
        onActive={(index) => {
          setActive(index);
        }}
        onPick={pick}
        onKeepText={dismiss}
        onClose={() => setClosedOutside(`${word}:${query}`)}
      />
    </>
  );
  return { open, listId, activeId: activeOption ? optionId(listId, active) : undefined, armed, ui, onKey, dismiss };
}
