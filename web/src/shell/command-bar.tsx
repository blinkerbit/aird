// The command bar (Ctrl/⌘ K): every action that applies now, every section,
// and search across sections, in one list. Type to narrow; Enter runs.
import { signal } from '@preact/signals';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { ActionDef } from '@contracts/actions';
import type { SearchHit, SearchProvider } from '@contracts/search';
import type { SectionManifest } from '@contracts/section';
import { actionContext, actionsFor, loadSectionActions, runAction, shortcutLabels } from '@actions';
import { Dialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { moveActive, OptionList, optionId } from '@kit/options';
import type { OptionSection } from '@kit/options';
import { t } from '@lib/i18n';
import { parseQuery } from '@query';
import { closeCommandBar, commandBar } from './command-state';
import { mayUse, navigate, sections } from './state';

export { closeCommandBar, commandBar, openCommandBar } from './command-state';

export type Command =
  | { readonly kind: 'action'; readonly key: string; readonly def: ActionDef; readonly label: string }
  | { readonly kind: 'go'; readonly key: string; readonly section: SectionManifest; readonly label: string }
  | { readonly kind: 'hit'; readonly key: string; readonly hit: SearchHit };

const MAX_ACTIONS = 8;
const HITS_PER_PROVIDER = 5;
const SEARCH_DEBOUNCE_MS = 150;
const MIN_SEARCH = 2;

/** How well `label` matches what was typed (0: not at all). Words may come in any order. */
export function matchScore(label: string, typed: string): number {
  const words = typed.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 1;
  const text = label.toLocaleLowerCase();
  let score = 0;
  for (const word of words) {
    const at = text.indexOf(word);
    if (at < 0) return 0;
    if (at === 0) score += 3;
    else if (/[\s\-_/.:]/.test(text[at - 1] ?? '')) score += 2;
    else score += 1;
  }
  return score;
}

function ranked<T>(items: readonly T[], label: (item: T) => string, typed: string): T[] {
  return items
    .map((item, at) => ({ item, at, score: matchScore(label(item), typed) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map((entry) => entry.item);
}

/** Search providers of the sections this person may use, loaded once. */
const providers = signal<readonly SearchProvider[]>([]);
let prepared: Promise<void> | null = null;

function prepare(list: readonly SectionManifest[]): Promise<void> {
  prepared ??= Promise.all([
    ...list.map((section) => loadSectionActions(section).catch(() => undefined)),
    Promise.all(list.flatMap((section) => (section.search ? [section.search().catch(() => null)] : []))).then((found) => {
      providers.value = found.filter((provider): provider is SearchProvider => provider !== null);
    }),
  ]).then(() => undefined);
  return prepared;
}

interface Found {
  readonly provider: SearchProvider;
  readonly hits: readonly SearchHit[];
}

function useSearch(text: string, enabled: boolean): { found: readonly Found[]; busy: boolean } {
  const [state, setState] = useState<{ text: string; found: readonly Found[]; busy: boolean }>({ text: '', found: [], busy: false });
  const list = providers.value;
  useEffect(() => {
    const typed = text.trim();
    if (!enabled || typed.length < MIN_SEARCH || !list.length) {
      setState({ text, found: [], busy: false });
      return;
    }
    const abort = new AbortController();
    setState((was) => ({ text, found: was.found, busy: true }));
    const timer = setTimeout(() => {
      const query = parseQuery(typed).node;
      let left = list.length;
      const results = new Map<string, Found>();
      const settle = () => {
        left -= 1;
        if (abort.signal.aborted) return;
        setState({ text, found: list.flatMap((provider) => results.get(provider.id) ?? []), busy: left > 0 });
      };
      for (const provider of list) {
        provider.search(query, typed, { limit: HITS_PER_PROVIDER, signal: abort.signal }).then(
          (hits) => {
            if (hits.length) results.set(provider.id, { provider, hits: hits.slice(0, HITS_PER_PROVIDER) });
            settle();
          },
          settle,
        );
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [text, enabled, list]);
  return { found: state.found, busy: state.busy };
}

function CommandView({ item }: Readonly<{ item: Command }>) {
  if (item.kind === 'hit') {
    return (
      <>
        <Icon name={item.hit.icon ?? 'file'} size={16} class="opacity-70" />
        <span class="min-w-0 flex-1">
          <span class="block truncate">{item.hit.title}</span>
          {item.hit.subtitle ? <span class="block truncate text-xs text-fg-muted">{item.hit.subtitle}</span> : null}
        </span>
      </>
    );
  }
  const icon = item.kind === 'go' ? item.section.icon : (item.def.icon ?? 'command');
  const keys = item.kind === 'action' ? shortcutLabels(item.def.shortcut) : [];
  return (
    <>
      <Icon name={icon} size={16} class={item.kind === 'action' && item.def.danger ? 'text-fg-error' : 'opacity-70'} />
      <span class="min-w-0 flex-1 truncate">{item.label}</span>
      {keys.map((key) => (
        <kbd key={key} class="kit-menu-shortcut">
          {key}
        </kbd>
      ))}
    </>
  );
}

function run(item: Command): void {
  closeCommandBar();
  // After the bar has closed, so focus goes back first and a confirm dialog can open.
  setTimeout(() => {
    if (item.kind === 'action') void runAction(item.def);
    else if (item.kind === 'go' && item.section.nav) navigate(item.section.nav.path);
    else if (item.kind === 'hit' && item.hit.ref.url) navigate(item.hit.ref.url);
  }, 0);
}

export function CommandBar() {
  const { open, text: initial } = commandBar.value;
  const [text, setText] = useState(initial);
  const [active, setActive] = useState(0);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const allowed = sections.value.filter((section) => mayUse(section));

  useEffect(() => {
    if (!open) return;
    setText(initial);
    setActive(0);
    void prepare(allowed);
    // Only when it opens.
  }, [open]);

  const typed = text.trim();
  const ctx = actionContext.value;
  const actions = ranked(
    actionsFor(ctx).map((def): Command => ({ kind: 'action', key: `a:${def.id}`, def, label: t(def.label) })),
    (item) => (item.kind === 'hit' ? item.hit.title : item.label),
    typed,
  ).slice(0, MAX_ACTIONS);
  const places = ranked(
    allowed
      .filter((section) => section.nav)
      .sort((a, b) => (a.nav?.order ?? 0) - (b.nav?.order ?? 0))
      .map((section): Command => ({ kind: 'go', key: `g:${section.id}`, section, label: t('core.command.goToSection', { section: t(section.title) }) })),
    (item) => (item.kind === 'go' ? `${item.label} ${t(item.section.title)}` : ''),
    typed,
  );
  const { found, busy } = useSearch(text, open);
  const sectionsShown: OptionSection<Command>[] = [
    { key: 'actions', heading: t('core.command.actions'), items: actions },
    { key: 'go', heading: t('core.command.goTo'), items: places },
    ...found.map(({ provider, hits }) => ({
      key: `p:${provider.id}`,
      heading: t(provider.label),
      items: hits.map((hit): Command => ({ kind: 'hit', key: `h:${provider.id}:${hit.ref.kind}:${hit.ref.accountId ?? ''}:${hit.ref.id}`, hit })),
    })),
  ];
  const items = sectionsShown.flatMap((section) => section.items);

  useEffect(() => setActive(0), [typed, items.length]);

  let status = null;
  if (!items.length) {
    status = <div class="kit-picker-empty">{t(busy ? 'core.state.searching' : 'core.picker.noMatches')}</div>;
  }

  return (
    <Dialog open={open} onClose={closeCommandBar} title={t('core.command.title')} hideTitle size="lg" class="shell-command" initialFocus="input">
      <div class="shell-command-search">
        <Icon name="search" size={18} class="opacity-60" />
        <input
          ref={input}
          type="text"
          role="combobox"
          autoComplete="off"
          spellcheck={false}
          aria-label={t('core.command.title')}
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={items[active] ? optionId(listId, active) : undefined}
          placeholder={t('core.command.placeholder')}
          value={text}
          onInput={(event) => setText(event.currentTarget.value)}
          onKeyDown={(event) => {
            const moved = moveActive(event.key, active, items.length);
            if (moved !== null) {
              event.preventDefault();
              setActive(moved);
              return;
            }
            const item = items[active];
            if (event.key === 'Enter' && item) {
              event.preventDefault();
              run(item);
            }
          }}
        />
        {busy ? <span class="loading loading-spinner loading-xs opacity-60" aria-hidden="true" /> : null}
        <kbd class="kit-menu-shortcut max-sm:hidden">Esc</kbd>
      </div>
      <OptionList
        id={listId}
        label={t('core.command.title')}
        sections={sectionsShown}
        active={active}
        itemKey={(item) => item.key}
        render={(item) => <CommandView item={item} />}
        onActive={setActive}
        onPick={run}
        busy={busy}
        status={status}
        class="shell-command-list"
      />
    </Dialog>
  );
}
