// One picker for people, tags, files, folders, calendars — anything a
// SearchProvider can find. Results from several providers show in groups as
// they arrive; chosen items show as chips.
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { QueryNode } from '@contracts/query';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { t } from '@lib/i18n';
import { Chip } from '../chip';
import { cx } from '../cx';
import { describedBy, FieldFrame } from '../field';
import { Icon } from '../icons';
import { Popover } from '../popover';
import { OptionList, optionId } from '../options';

export function hitKey(hit: SearchHit): string {
  return `${hit.ref.kind}:${hit.ref.accountId ?? ''}:${hit.ref.id}`;
}

interface Group {
  provider: SearchProvider;
  hits: readonly SearchHit[];
  status: 'loading' | 'done' | 'error';
}

export interface PickerProps {
  label: string;
  hideLabel?: boolean;
  providers: readonly SearchProvider[];
  value: readonly SearchHit[];
  onChange: (value: readonly SearchHit[]) => void;
  multiple?: boolean;
  placeholder?: string;
  /** Turn typed text into an entry no provider knows (an email address, a new tag), or null. */
  freeEntry?: (text: string) => SearchHit | null;
  /** Parse the text for providers that take a query tree. */
  parse?: (text: string) => QueryNode | null;
  /** Results per provider. */
  limit?: number;
  /** Characters before searching; 0 also suggests on focus. */
  minChars?: number;
  hint?: string;
  error?: string | null;
  renderHit?: (hit: SearchHit) => ComponentChildren;
  class?: string;
}

const DEBOUNCE_MS = 120;

function searchOne(provider: SearchProvider, query: QueryNode | null, text: string, limit: number, signal: AbortSignal): Promise<Group> {
  return provider.search(query, text, { limit, signal }).then(
    (hits) => ({ provider, hits, status: 'done' as const }),
    () => ({ provider, hits: [], status: 'error' as const }),
  );
}

interface SearchState {
  groups: readonly Group[];
  /** The text these groups answer; behind the typed text while a search waits to start. */
  text: string | null;
}

/** Ask every provider, showing each group as it answers. */
function useProviderSearch(providers: readonly SearchProvider[], text: string, enabled: boolean, limit: number, parse?: (text: string) => QueryNode | null): SearchState {
  const [state, setState] = useState<SearchState>({ groups: [], text: null });
  // Callers pass a new array, often of new providers, on every render
  // (providers={[people]}), so a search follows the providers' ids: keyed on
  // the array, a parent busy re-rendering (data arriving) would abort every
  // search before it answered. A search that starts uses the latest of each.
  const latest = useRef({ providers, parse, limit });
  latest.current = { providers, parse, limit };
  const ids = providers.map((provider) => provider.id).join('\n');
  useEffect(() => {
    if (!enabled) {
      setState({ groups: [], text: null });
      return;
    }
    const controller = new AbortController();
    const settle = (group: Group) => {
      if (controller.signal.aborted) return;
      setState((now) => ({ ...now, groups: now.groups.map((item) => (item.provider.id === group.provider.id ? group : item)) }));
    };
    const timer = setTimeout(() => {
      const { providers: asked, parse: parseNow, limit: limitNow } = latest.current;
      const query = parseNow?.(text) ?? null;
      setState({ text, groups: asked.map((provider) => ({ provider, hits: [], status: 'loading' })) });
      for (const provider of asked) void searchOne(provider, query, text, limitNow, controller.signal).then(settle);
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, enabled, ids]);
  return state;
}

interface ResultsInput {
  providers: readonly SearchProvider[];
  text: string;
  enabled: boolean;
  limit: number;
  parse?: (text: string) => QueryNode | null;
  freeEntry?: (text: string) => SearchHit | null;
  chosen: ReadonlySet<string>;
}

/** The options to show for the typed text, and whether they're still coming. */
function usePickerResults({ providers, text, enabled, limit, parse, freeEntry, chosen }: ResultsInput) {
  const search = useProviderSearch(providers, text, enabled, limit, parse);
  const trimmed = text.trim();
  const free = trimmed && freeEntry ? freeEntry(trimmed) : null;
  const sections = collectSections(search.groups, chosen, free);
  return {
    sections,
    options: sections.flatMap((section) => section.hits),
    /** The results answer an earlier text (the search waits to start). */
    stale: enabled && search.text !== text,
    loading: search.groups.some((group) => group.status === 'loading'),
    failed: search.groups.length > 0 && search.groups.every((group) => group.status === 'error'),
  };
}

/** The best match for `text` across providers, skipping chosen ones; or its free entry. */
async function bestMatch(input: Omit<ResultsInput, 'enabled'>): Promise<SearchHit | null> {
  const { providers, text, limit, parse, freeEntry, chosen } = input;
  const query = parse?.(text) ?? null;
  const signal = new AbortController().signal;
  const groups = await Promise.all(providers.map((provider) => searchOne(provider, query, text, limit, signal)));
  const fresh = (hit: SearchHit | null | undefined) => (hit && !chosen.has(hitKey(hit)) ? hit : null);
  return groups.flatMap((group) => group.hits).find((hit) => fresh(hit)) ?? fresh(freeEntry?.(text));
}

interface Section {
  key: string;
  /** Group heading, or null for the free entry. */
  heading: string | null;
  hits: readonly SearchHit[];
}

/** Options in display order: each provider's new hits, then the free entry if it adds something. */
function collectSections(groups: readonly Group[], chosen: ReadonlySet<string>, free: SearchHit | null): Section[] {
  const seen = new Set(chosen);
  const fresh = (hit: SearchHit) => {
    const key = hitKey(hit);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  const sections: Section[] = [];
  for (const group of groups) {
    const hits = group.hits.filter(fresh);
    if (hits.length) sections.push({ key: group.provider.id, heading: groups.length > 1 ? t(group.provider.label) : null, hits });
  }
  if (free && fresh(free)) sections.push({ key: '__free', heading: null, hits: [free] });
  return sections;
}

interface PickerListProps {
  id: string;
  label: string;
  sections: readonly Section[];
  active: number;
  loading: boolean;
  failed: boolean;
  onActive: (index: number) => void;
  onPick: (hit: SearchHit) => void;
  renderHit?: (hit: SearchHit) => ComponentChildren;
}

function PickerList({ id, label, sections, active, loading, failed, onActive, onPick, renderHit }: Readonly<PickerListProps>) {
  const total = sections.reduce((sum, section) => sum + section.hits.length, 0);
  let status: ComponentChildren = null;
  if (failed) {
    status = (
      <div class="kit-picker-empty text-fg-error" role="alert">
        {t('core.picker.failed')}
      </div>
    );
  } else if (!total) {
    status = <div class="kit-picker-empty">{t(loading ? 'core.state.searching' : 'core.picker.noMatches')}</div>;
  }
  return (
    <OptionList
      id={id}
      label={label}
      sections={sections.map((section) => ({ key: section.key, heading: section.heading, items: section.hits }))}
      active={active}
      itemKey={hitKey}
      render={(hit) => (renderHit ? renderHit(hit) : <DefaultHit hit={hit} />)}
      onActive={onActive}
      onPick={onPick}
      busy={loading}
      status={status}
    />
  );
}

function DefaultHit({ hit }: Readonly<{ hit: SearchHit }>) {
  return (
    <>
      <Icon name={hit.icon ?? 'file'} size={16} class="opacity-70" />
      <span class="min-w-0 flex-1">
        <span class="block truncate">{hit.title}</span>
        {hit.subtitle ? <span class="block truncate text-xs text-fg-muted">{hit.subtitle}</span> : null}
      </span>
    </>
  );
}

export function Picker(props: Readonly<PickerProps>) {
  const {
    label,
    hideLabel,
    providers,
    value,
    onChange,
    multiple = false,
    placeholder,
    freeEntry,
    parse,
    limit = 8,
    minChars = 1,
    hint,
    error,
    renderHit,
    class: className,
  } = props;
  const id = useId();
  const listId = useId();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const enabled = open && text.trim().length >= minChars;
  const { sections, options, stale, loading, failed } = usePickerResults({ providers, text, enabled, limit, parse, freeEntry, chosen: new Set(value.map(hitKey)) });
  const showList = open && (options.length > 0 || loading || failed || text.trim().length >= Math.max(minChars, 1));

  useEffect(() => setActive(0), [options.length, text]);

  // Changes build on the last value sent, not the last one rendered: two picks
  // can land before the parent re-renders (see resolveLater).
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const commit = (next: readonly SearchHit[]) => {
    latest.current.value = next;
    latest.current.onChange(next);
  };
  const pick = (hit: SearchHit, clear = true) => {
    commit(multiple ? [...latest.current.value, hit] : [hit]);
    if (clear) setText('');
    if (!multiple) setOpen(false);
    input.current?.focus();
  };
  const remove = (hit: SearchHit) => {
    commit(latest.current.value.filter((item) => hitKey(item) !== hitKey(hit)));
    input.current?.focus();
  };
  // Enter before the results caught up with the typing (fast typists): the text
  // becomes a waiting chip, resolves in the background, and the box is free for
  // the next entry at once. Nothing found gives the text back to fix.
  const [waiting, setWaiting] = useState<readonly string[]>([]);
  const resolveLater = (typed: string) => {
    setText('');
    setWaiting((list) => [...list, typed]);
    void bestMatch({ providers, text: typed, limit, parse, freeEntry, chosen: new Set(value.map(hitKey)) }).then((hit) => {
      setWaiting((list) => list.filter((item, at) => item !== typed || at !== list.indexOf(typed)));
      if (!hit) setText((current) => current || typed);
      else if (!latest.current.value.some((item) => hitKey(item) === hitKey(hit))) pick(hit, false);
    });
  };

  const step = (delta: number) => {
    setOpen(true);
    if (options.length) setActive((at) => (at + delta + options.length) % options.length);
  };

  const keyHandlers: Record<string, (event: KeyboardEvent) => boolean | void> = {
    ArrowDown: () => step(1),
    ArrowUp: () => step(-1),
    Enter: () => {
      // Results for an earlier text would pick the wrong thing.
      if ((stale || loading) && text.trim()) {
        resolveLater(text.trim());
      } else {
        const hit = options[active];
        if (!showList || !hit) return false;
        pick(hit);
      }
      // Shut until asked for again (typing, an arrow key, a click): suggestions
      // for the emptied box, or a late pick, would otherwise reopen it over
      // what's below, such as a dialog's Save button.
      setOpen(false);
    },
    Escape: (event) => {
      if (!showList && !text) return false;
      event.stopPropagation();
      if (showList) setOpen(false);
      else setText('');
    },
    Backspace: () => {
      const last = value[value.length - 1];
      if (text || !multiple || !last) return false;
      remove(last);
    },
  };

  const single = multiple ? undefined : value[0];
  return (
    <FieldFrame id={id} label={label} hideLabel={hideLabel} hint={hint} error={error} class={className}>
      <div ref={box} class={cx('input kit-input kit-picker', error && 'input-error')}>
        {multiple
          ? value.map((hit) => <Chip key={hitKey(hit)} label={hit.title} icon={hit.icon} size="sm" onRemove={() => remove(hit)} />)
          : null}
        {waiting.map((typed, at) => (
          <span key={`${at}:${typed}`} class="kit-chip kit-tone-neutral kit-chip-sm kit-chip-waiting" aria-busy="true">
            <span class="loading loading-spinner" aria-hidden="true" />
            <span class="kit-chip-label">{typed}</span>
          </span>
        ))}
        <input
          ref={input}
          id={id}
          type="text"
          role="combobox"
          autoComplete="off"
          class="kit-picker-input"
          value={text}
          placeholder={single ? single.title : placeholder}
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && options[active] ? optionId(listId, active) : undefined}
          aria-describedby={describedBy(id, hint, error)}
          aria-invalid={error ? 'true' : undefined}
          onFocus={() => setOpen(true)}
          // Already focused, a press is the way to ask for the list again.
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onInput={(event) => {
            setText(event.currentTarget.value);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            const handler = keyHandlers[event.key];
            if (handler && handler(event) !== false) event.preventDefault();
          }}
        />
        {loading ? <span class="loading loading-spinner loading-xs opacity-60" aria-hidden="true" /> : null}
        {!multiple && single ? (
          <button type="button" class="kit-input-btn" aria-label={t('core.action.clear')} onClick={() => onChange([])}>
            <Icon name="x" size={14} />
          </button>
        ) : null}
      </div>
      <Popover anchor={box.current} open={showList} onClose={() => setOpen(false)} placement="bottom-start" matchWidth class="kit-picker-popover">
        <PickerList
          id={listId}
          label={label}
          sections={sections}
          active={active}
          loading={loading}
          failed={failed}
          onActive={setActive}
          onPick={pick}
          renderHit={renderHit}
        />
      </Popover>
    </FieldFrame>
  );
}
