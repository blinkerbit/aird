// The search box every section uses. The typed text is the query; the chips
// under it show the filters it holds (click one to edit it in the text, × to
// take it out), and suggestions offer field names and values while typing.
// A Filters menu adds a filter without knowing the syntax.
import type { Ref } from 'preact';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { MessageKey } from '@contracts/ui';
import { IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { cx } from '@kit/cx';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import type { MenuEntry } from '@kit/menu';
import { moveActive, OptionList, optionId } from '@kit/options';
import { Popover } from '@kit/popover';
import { mergeRefs } from '@kit/refs';
import { t } from '@lib/i18n';
import { fieldNamed } from './fields';
import type { FieldDef } from './fields';
import { IMPLIED_CMP, parseQuery } from './parse';
import type { ProblemKind, TermToken } from './parse';
import { addTerm, removeToken } from './print';
import { applySuggestion, caretContext, suggestionsAt, valueSuggestions } from './suggest';
import type { Suggestion, ValueSuggester, ValueSuggestion } from './suggest';

export interface QueryInputProps {
  /** Already translated; spoken, and shown as the placeholder unless one is given. */
  label: string;
  value: string;
  onValue: (text: string) => void;
  /** Enter with no suggestion chosen. */
  onSubmit?: (text: string) => void;
  /** What this box understands. */
  fields: readonly FieldDef[];
  /** Values for person, tag and place fields. */
  suggest?: ValueSuggester;
  placeholder?: string;
  /** Show the filters as chips under the box (default true). */
  chips?: boolean;
  /** Show the Filters menu button (default true). */
  filtersMenu?: boolean;
  autoFocus?: boolean;
  size?: 'sm' | 'md';
  class?: string;
  ref?: Ref<HTMLInputElement>;
}

const LOOKUP_DEBOUNCE_MS = 120;
const LOOKUP_LIMIT = 8;

const PROBLEM: Readonly<Record<ProblemKind, MessageKey>> = {
  unclosed: 'core.query.unclosed',
  unopened: 'core.query.unopened',
  'dangling-or': 'core.query.danglingOr',
};

interface Lookup {
  readonly key: string;
  readonly values: readonly ValueSuggestion[];
  readonly status: 'loading' | 'done' | 'error';
}

/** Values for person, tag and place fields, from the section, a moment after typing stops. */
function useLookup(field: FieldDef | null, prefix: string, enabled: boolean, suggest: ValueSuggester | undefined): Lookup | null {
  const key = field ? `${field.name}\u0000${prefix}` : '';
  const [state, setState] = useState<Lookup | null>(null);
  useEffect(() => {
    if (!enabled || !field || !suggest) return;
    const abort = new AbortController();
    setState((was) => ({ key, values: was?.values ?? [], status: 'loading' }));
    const timer = setTimeout(() => {
      suggest(field, prefix, abort.signal).then(
        (values) => {
          if (!abort.signal.aborted) setState({ key, values: values.slice(0, LOOKUP_LIMIT), status: 'done' });
        },
        () => {
          if (!abort.signal.aborted) setState({ key, values: [], status: 'error' });
        },
      );
    }, LOOKUP_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
    // `key` covers field and prefix.
  }, [key, enabled, suggest]);
  return enabled && state ? state : null;
}

const lowerFirst = (text: string) => text.charAt(0).toLocaleLowerCase() + text.slice(1);

/** 'From: ana', 'Unread' (a choice says it all), 'Larger than: 5MB', 'Not in: trash'. */
function chipLabel(token: TermToken, field: FieldDef): string {
  const choice = field.choices?.find((one) => one.value === token.value.toLowerCase());
  const implied = IMPLIED_CMP[field.name] ?? '=';
  const name = t(field.label);
  let plain: string;
  if (choice) plain = t(choice.label);
  else if (token.cmp === implied) plain = t('core.query.chip', { field: name, value: token.value });
  else plain = `${name} ${token.cmp} ${token.value}`;
  return token.negated ? t('core.query.not', { filter: lowerFirst(plain) }) : plain;
}

function SuggestionView({ item }: Readonly<{ item: Suggestion }>) {
  if (item.kind === 'field') {
    return (
      <>
        <Icon name={item.field.icon ?? 'filter'} size={16} class="opacity-70" />
        <span class="min-w-0 flex-1 truncate">{t(item.field.label)}</span>
        <kbd class="kit-menu-shortcut">{item.field.name}:</kbd>
      </>
    );
  }
  const { value } = item;
  return (
    <>
      <Icon name={value.icon ?? item.field.icon ?? 'search'} size={16} class="opacity-70" />
      <span class="min-w-0 flex-1">
        <span class="block truncate">{value.label ?? value.value}</span>
        {value.detail ? <span class="block truncate text-xs text-fg-muted">{value.detail}</span> : null}
      </span>
    </>
  );
}

const suggestionKey = (item: Suggestion) => (item.kind === 'field' ? `f:${item.field.name}` : `v:${item.value.value}`);

function filterMenu(fields: readonly FieldDef[], add: (field: FieldDef, value: string | null) => void): MenuEntry[] {
  return fields
    .filter((field) => field.menu !== false)
    .map((field) => {
      const base = { id: field.name, label: t(field.label), ...(field.icon ? { icon: field.icon } : {}) };
      if (field.kind === 'choice' && field.choices?.length) {
        return { ...base, items: field.choices.map((choice) => ({ id: `${field.name}:${choice.value}`, label: t(choice.label), run: () => add(field, choice.value) })) };
      }
      return { ...base, run: () => add(field, null) };
    });
}

export function QueryInput(props: Readonly<QueryInputProps>) {
  const { label, value, onValue, onSubmit, fields, suggest, placeholder, chips = true, filtersMenu = true, autoFocus, size = 'md', class: className, ref: outerRef } = props;
  const inputId = useId();
  const listId = useId();
  const input = useRef<HTMLInputElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState(value.length);
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const pendingCaret = useRef<number | null>(null);

  const names = useMemo(() => fields.map((field) => field.name), [fields]);
  const parsed = useMemo(() => parseQuery(value, { fields: names }), [value, names]);
  const context = useMemo(() => caretContext(value, parsed.tokens, caret, fields), [value, parsed, caret, fields]);
  const local = useMemo(() => suggestionsAt(context, fields), [context, fields]);
  const lookup = useLookup(context.field, context.prefix, focused && open && local.lookup, suggest);
  const items = local.lookup ? valueSuggestions(context, lookup?.values ?? []) : local.items;
  const sections = [{ key: 'all', heading: null, items }];
  const showList = focused && open && (items.length > 0 || lookup?.status === 'loading');

  useEffect(() => setActive(0), [items.length, context.token?.start, context.field?.name]);

  useLayoutEffect(() => {
    const at = pendingCaret.current;
    const el = input.current;
    if (at === null || !el) return;
    pendingCaret.current = null;
    el.setSelectionRange(at, at);
    setCaret(at);
  }, [value]);

  const readCaret = () => setCaret(input.current?.selectionStart ?? value.length);

  const change = (text: string, at: number) => {
    pendingCaret.current = at;
    onValue(text);
    input.current?.focus();
  };

  const pick = (item: Suggestion) => {
    const next = applySuggestion(value, item);
    setOpen(item.kind === 'field');
    change(next.text, next.caret);
  };

  const add = (field: FieldDef, choice: string | null) => {
    if (choice !== null) {
      const text = addTerm(value, { op: 'term', field: field.name, value: choice, quoted: false, cmp: IMPLIED_CMP[field.name] ?? '=' });
      setOpen(false);
      change(`${text} `, text.length + 1);
      return;
    }
    const lead = value.trim() ? `${value.trimEnd()} ` : '';
    const text = `${lead}${field.name}:`;
    setOpen(true);
    change(text, text.length);
  };

  const keyHandlers: Record<string, (event: KeyboardEvent) => boolean | void> = {
    Enter: () => {
      const item = items[active];
      if (showList && item) {
        pick(item);
        return;
      }
      setOpen(false);
      onSubmit?.(value);
    },
    Escape: (event) => {
      if (showList) {
        event.stopPropagation();
        setOpen(false);
        return;
      }
      if (!value) return false;
      event.stopPropagation();
      change('', 0);
    },
  };

  const filterChips = chips
    ? parsed.tokens.filter(
        (token): token is TermToken =>
          token.kind === 'term' && token.value !== '' && fieldNamed(fields, token.field) !== null && !(focused && token === context.token),
      )
    : [];
  const problem = parsed.problems[0];

  return (
    <div class={cx('kit-query', className)}>
      <label for={inputId} class="sr-only">
        {label}
      </label>
      <div ref={box} class={cx('input kit-input kit-query-box w-full', size === 'sm' && 'input-sm')}>
        <Icon name="search" size={16} class="opacity-60" />
        <input
          ref={mergeRefs(input, outerRef)}
          id={inputId}
          type="text"
          role="combobox"
          enterKeyHint="search"
          autoComplete="off"
          spellcheck={false}
          autoFocus={autoFocus}
          class="grow"
          value={value}
          placeholder={placeholder ?? label}
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && items[active] ? optionId(listId, active) : undefined}
          onInput={(event) => {
            onValue(event.currentTarget.value);
            setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
            setOpen(true);
          }}
          onFocus={() => {
            setFocused(true);
            readCaret();
          }}
          onBlur={() => {
            setFocused(false);
            setOpen(false);
          }}
          onClick={readCaret}
          onKeyUp={(event) => {
            if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') readCaret();
          }}
          onKeyDown={(event) => {
            const moved = moveActive(event.key, active, items.length);
            if (moved !== null && (showList || event.key === 'ArrowDown')) {
              event.preventDefault();
              setOpen(true);
              if (showList) setActive(moved);
              return;
            }
            const handler = keyHandlers[event.key];
            if (handler && handler(event) !== false) event.preventDefault();
          }}
        />
        {lookup?.status === 'loading' ? <span class="loading loading-spinner loading-xs opacity-60" aria-hidden="true" /> : null}
        {value ? <IconButton icon="x" label={t('core.action.clear')} size="xs" variant="ghost" onClick={() => change('', 0)} /> : null}
        {filtersMenu ? <MenuButton entries={filterMenu(fields, add)} label={t('core.query.filters')} icon="filter" size="xs" variant="ghost" /> : null}
      </div>
      <Popover anchor={box.current} open={showList} onClose={() => setOpen(false)} placement="bottom-start" matchWidth class="kit-picker-popover">
        <OptionList
          id={listId}
          label={label}
          sections={sections}
          active={active}
          itemKey={suggestionKey}
          render={(item) => <SuggestionView item={item} />}
          onActive={setActive}
          onPick={pick}
          busy={lookup?.status === 'loading'}
        />
      </Popover>
      {filterChips.length ? (
        <ul class="kit-query-chips" aria-label={t('core.query.filters')}>
          {filterChips.map((token) => {
            const field = fieldNamed(fields, token.field);
            if (!field) return null;
            const text = chipLabel(token, field);
            return (
              <li key={`${token.start}:${token.end}`}>
                <Chip
                  label={text}
                  icon={field.icon}
                  size="sm"
                  color={token.negated ? 'amber' : 'neutral'}
                  title={value.slice(token.start, token.end)}
                  onClick={() => {
                    const el = input.current;
                    if (!el) return;
                    el.focus();
                    el.setSelectionRange(token.valueStart, token.end);
                    setCaret(token.end);
                  }}
                  onRemove={() => {
                    const next = removeToken(value, token);
                    change(next, Math.min(token.start, next.length));
                  }}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
      {problem ? (
        <p class="kit-field-hint" aria-live="polite">
          {t(PROBLEM[problem.kind])}
        </p>
      ) : null}
    </div>
  );
}
