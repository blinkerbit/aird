// Mail's search box and, while searching, the bar under it.
//
// The box holds what is typed; Enter (or a recent search) runs it, which puts
// it in the URL (?q=), so Back and links work. The clear button and Escape
// leave the search. Focused and empty, the box offers recent searches; the
// options button opens the search form (FilterPanel).
//
// The bar shows where the search looks (mail, everything, this folder), the
// filters in effect as chips (× takes one out at once), and Save search,
// Make a rule and Clear search.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { promptDialog } from '@kit/dialog';
import { Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { moveActive, OptionList, optionId } from '@kit/options';
import { Popover } from '@kit/popover';
import { toast } from '@kit/toast';
import type { MessageKey } from '@contracts/ui';
import { fieldNamed, IMPLIED_CMP, parseQuery, QueryInput, removeToken, type TermToken } from '@query';
import { navigate, t } from '@shell';
import type { ListPlan } from '../data/list';
import { plural } from '../i18n';
import type { MailboxSet } from '../data/mailboxes';
import { go, routeUrl, type MailRoute, type SearchScope } from '../state/route';
import { MAIL_FIELDS, MAIL_FIELD_NAMES } from './fields';
import { FilterPanel } from './FilterPanel';
import { clearRecentSearches, forgetSearch, recentSearches, rememberSearch } from './recent';
import { findSaved, nameFor, ruleUrl, saveSearch } from './saved';
import { setSnippetSearch } from './snippets';
import { suggestMailValues } from './suggest';
import { EncryptedSearchNote } from '../e2ee/ui';

/** The account whose folders the search form offers. */
function formSet(route: MailRoute, plan: ListPlan | null, sets: ReadonlyMap<string, MailboxSet>): MailboxSet | undefined {
  return sets.get(route.account ?? plan?.account ?? '') ?? (plan?.account ? sets.get(plan.account) : undefined);
}

/** "This folder" means something where a folder is open (not a view across folders). */
export const canSearchFolder = (route: MailRoute): boolean => !route.view;

/** Run a search from where Mail is: it opens no message, and keeps the scope unless told. */
export function runSearch(route: MailRoute, text: string, scope?: SearchScope): void {
  const q = text.trim();
  if (q) rememberSearch(q);
  go(route, { q, email: null, emailAccount: null, ...(scope ? { scope } : {}) });
}

/**
 * While recent searches show, the box's combobox points at them: it lists
 * them (aria-controls), says so (aria-expanded) and names the one the arrows
 * are on (aria-activedescendant). Put back as soon as they go, before the box
 * draws its own suggestions.
 */
function useRecentAria(input: { current: HTMLInputElement | null }, open: boolean, listId: string, active: number) {
  const saved = useRef<string | null>(null);
  const restore = () => {
    const el = input.current;
    if (!el || saved.current === null) return;
    el.setAttribute('aria-controls', saved.current);
    el.setAttribute('aria-expanded', 'false');
    if (el.getAttribute('aria-activedescendant')?.startsWith(listId)) el.removeAttribute('aria-activedescendant');
    saved.current = null;
  };
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    if (!open) {
      restore();
      return;
    }
    if (saved.current === null) saved.current = el.getAttribute('aria-controls') ?? '';
    el.setAttribute('aria-controls', listId);
    el.setAttribute('aria-expanded', 'true');
    if (active >= 0) el.setAttribute('aria-activedescendant', optionId(listId, active));
    else el.removeAttribute('aria-activedescendant');
  });
  return restore;
}

export interface MailSearchProps {
  readonly route: MailRoute;
  readonly plan: ListPlan | null;
  readonly sets: ReadonlyMap<string, MailboxSet>;
}

export function MailSearch({ route, plan, sets }: Readonly<MailSearchProps>) {
  const [text, setText] = useState(route.q);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(-1);
  const [panel, setPanel] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const typed = useRef(false);
  const listId = useId();
  const recent = recentSearches();
  const showRecent = focused && !dismissed && !text && recent.length > 0;
  const restore = useRecentAria(input, showRecent, listId, active);

  // The URL is the truth: Back, a link or the sidebar change the search.
  useEffect(() => setText(route.q), [route.q]);
  // Rows mark the words searched for while the list shows results.
  const partsKey = plan?.searching ? JSON.stringify(plan.parts.map((part) => [part.account, part.spec.filter])) : '';
  useEffect(() => {
    setSnippetSearch(plan?.searching ? plan.parts.map((part) => ({ account: part.account, filter: part.spec.filter })) : null);
  }, [partsKey]);
  useEffect(() => () => setSnippetSearch(null), []);

  const submit = (value: string, scope?: SearchScope) => {
    restore();
    setDismissed(true);
    setActive(-1);
    setText(value.trim());
    runSearch(route, value, scope);
  };

  const onValue = (next: string) => {
    const byTyping = typed.current;
    typed.current = false;
    setText(next);
    setActive(-1);
    // Recent searches show on coming to an empty box, not under the box's own suggestions.
    setDismissed(true);
    // Emptied at once (the clear button, Escape): leave the search.
    if (!byTyping && next === '' && route.q) {
      restore();
      go(route, { q: '', email: null, emailAccount: null });
    }
  };

  const onKeyDownCapture = (event: KeyboardEvent) => {
    if (!showRecent) return;
    const moved = moveActive(event.key, Math.max(active, 0), recent.length);
    if (moved !== null && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      event.stopPropagation();
      // The first press lands on the first (Down) or last (Up) search.
      if (active >= 0) setActive(moved);
      else setActive(event.key === 'ArrowUp' ? recent.length - 1 : 0);
      return;
    }
    const chosen = recent[active];
    if (event.key === 'Enter' && chosen) {
      event.preventDefault();
      event.stopPropagation();
      submit(chosen);
    } else if (event.key === 'Delete' && event.shiftKey && chosen) {
      event.preventDefault();
      event.stopPropagation();
      forgetSearch(chosen);
      setActive(Math.min(active, recent.length - 2));
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      restore();
      setDismissed(true);
      setActive(-1);
    }
  };

  return (
    <div
      ref={wrap}
      class="mail-search"
      onInputCapture={() => {
        typed.current = true;
        restore();
      }}
      onKeyDownCapture={onKeyDownCapture}
      onFocusIn={(event) => {
        const inBox = event.target === input.current;
        setFocused(inBox);
        if (inBox) setDismissed(false);
      }}
      onFocusOut={(event) => {
        if (event.relatedTarget === input.current) return;
        restore();
        setFocused(false);
        setActive(-1);
      }}
    >
      <QueryInput
        ref={input}
        class="mail-search-box"
        label={t('mail.search.label')}
        placeholder={t('mail.search.placeholder')}
        value={text}
        onValue={onValue}
        onSubmit={(value) => submit(value)}
        fields={MAIL_FIELDS}
        suggest={suggestMailValues}
        chips={false}
        filtersMenu={false}
        size="sm"
      />
      <IconButton icon="filter" size="sm" variant="ghost" label={t('mail.search.options')} aria-haspopup="dialog" aria-expanded={panel} onClick={() => setPanel(true)} />
      <Popover anchor={wrap.current} open={showRecent} onClose={() => setDismissed(true)} placement="bottom-start" matchWidth class="kit-picker-popover mail-recent">
        <OptionList
          id={listId}
          label={t('mail.search.recent')}
          sections={[{ key: 'recent', heading: t('mail.search.recent'), items: recent }]}
          active={active}
          itemKey={(item) => item}
          render={(item) => (
            <>
              <Icon name="history" size={16} />
              <span class="min-w-0 flex-1 truncate">{item}</span>
            </>
          )}
          onActive={setActive}
          onPick={(item) => submit(item)}
          status={
            <div class="mail-recent-foot">
              <span class="text-xs text-fg-muted">{t('mail.search.recentHint')}</span>
              <Button
                size="xs"
                variant="link"
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => {
                  clearRecentSearches();
                  input.current?.focus();
                }}
              >
                {t('mail.search.clearRecent')}
              </Button>
            </div>
          }
        />
      </Popover>
      {panel ? (
        <FilterPanel
          text={text}
          scope={route.scope}
          canScopeFolder={canSearchFolder(route)}
          set={formSet(route, plan, sets)}
          onClose={() => setPanel(false)}
          onSearch={(query, scope) => {
            setPanel(false);
            submit(query, scope);
          }}
        />
      ) : null}
    </div>
  );
}

const SCOPE_LABELS: Readonly<Record<SearchScope, MessageKey>> = {
  mail: 'mail.search.scope.mail',
  everything: 'mail.search.scope.everything',
  folder: 'mail.search.scope.folder',
};

/** A filter in effect, for its chip: "From: ana", "Unread", "Not in: trash". */
function chipLabel(token: TermToken): string {
  const field = fieldNamed(MAIL_FIELDS, token.field);
  if (!field) return token.value;
  const choice = field.choices?.find((one) => one.value === token.value.toLowerCase());
  const name = t(field.label);
  let plain: string;
  if (choice) plain = t(choice.label);
  else if (token.cmp === (IMPLIED_CMP[field.name] ?? '=')) plain = t('mail.search.chip', { field: name, value: token.value });
  else plain = `${name} ${token.cmp} ${token.value}`;
  return token.negated ? t('mail.search.chipNot', { filter: plain }) : plain;
}

export function SearchBar({ route, plan }: Readonly<Pick<MailSearchProps, 'route' | 'plan'>>) {
  const q = route.q.trim();
  const [saving, setSaving] = useState(false);
  if (!q) return null;
  const { tokens } = parseQuery(q, { fields: MAIL_FIELD_NAMES });
  const chips = tokens.filter((token): token is TermToken => token.kind === 'term' && token.value !== '' && fieldNamed(MAIL_FIELDS, token.field) !== null);
  const saved = findSaved(q, route.scope);
  const folderScope = canSearchFolder(route);
  const accounts = new Set(plan?.parts.map((part) => part.account) ?? []).size;
  const where = route.view ? plan?.title : null;

  const save = async () => {
    const name = await promptDialog({ title: t('mail.search.saveTitle'), label: t('mail.search.saveName'), body: t('mail.search.saveBody'), value: nameFor(q), confirmLabel: t('mail.search.saveConfirm'), validate: (value) => (value.trim() ? null : t('mail.search.saveNameNeeded')) });
    if (!name?.trim()) return;
    setSaving(true);
    try {
      const made = await saveSearch(name, q, route.scope);
      toast({ message: t('mail.search.saved', { name: made.name }), tone: 'success', action: { label: t('mail.search.openSaved'), run: () => navigate(routeUrl({ account: route.account, view: `saved:${made.id}` })) } });
    } catch {
      toast({ message: t('mail.search.saveFailed'), tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="mail-search-bar" role="region" aria-label={t('mail.search.barLabel')}>
      {where ? (
        <span class="mail-search-where">
          <Icon name="search" size={14} />
          {t('mail.search.within', { place: where })}
        </span>
      ) : (
        <Select<SearchScope>
          label={t('mail.search.scope.label')}
          hideLabel
          size="sm"
          class="mail-search-scope"
          options={(['mail', 'everything', 'folder'] as const).filter((scope) => scope !== 'folder' || folderScope).map((value) => ({ value, label: t(SCOPE_LABELS[value]) }))}
          value={route.scope}
          onChange={(scope) => go(route, { scope, email: null, emailAccount: null })}
        />
      )}
      {accounts > 1 ? <span class="mail-search-accounts">{plural('mail.search.accounts', accounts)}</span> : null}
      {chips.length ? (
        <ul class="mail-search-chips" aria-label={t('mail.search.inEffect')}>
          {chips.map((token) => (
            <li key={`${token.start}:${token.end}`}>
              <Chip size="sm" label={chipLabel(token)} icon={fieldNamed(MAIL_FIELDS, token.field)?.icon} color={token.negated ? 'amber' : 'neutral'} title={q.slice(token.start, token.end)} onRemove={() => runSearch(route, removeToken(q, token))} />
            </li>
          ))}
        </ul>
      ) : null}
      <EncryptedSearchNote />
      <span class="mail-search-actions">
        {saved ? (
          <Button size="xs" variant="ghost" icon="check" onClick={() => navigate(routeUrl({ account: route.account, view: `saved:${saved.id}` }))}>
            {t('mail.search.isSaved', { name: saved.name })}
          </Button>
        ) : (
          <Button size="xs" variant="ghost" icon="bookmark-plus" busy={saving} onClick={() => void save()}>
            {t('mail.search.save')}
          </Button>
        )}
        <Button size="xs" variant="ghost" icon="filter" onClick={() => navigate(ruleUrl(q))}>
          {t('mail.search.makeRule')}
        </Button>
        <IconButton size="xs" variant="ghost" icon="x" label={t('mail.search.clear')} onClick={() => go(route, { q: '', email: null, emailAccount: null })} />
      </span>
    </div>
  );
}
