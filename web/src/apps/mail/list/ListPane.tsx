// The list column: search box, toolbar or bulk bar, and the message list for
// where Mail is (a folder, a view across accounts, a tag, a saved search or a
// search). Opening a row puts its conversation in the reader.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { getEngine, type LiveQuery, type QuerySpec } from '@engine';
import { createSelection, type Selection } from '@kit/list';
import { IconButton, Button } from '@kit/button';
import { EmptyState, ErrorState } from '@kit/states';
import { MenuButton, useContextMenu, type MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import { useBreakpoint } from '@kit/layout';
import { cx } from '@kit/cx';
import { Icon } from '@kit/icons';
import { QueryInput } from '@query';
import { getAction, runAction, actionContext, useActions, setSelection } from '@actions';
import type { MessageKey } from '@contracts/ui';
import { t, setSetting, getSetting } from '@shell';
import type { PlainDate } from '@lib/time';
import { formatDate } from '@lib/time';
import type { MailAccount } from '../data/accounts';
import type { MailboxSet } from '../data/mailboxes';
import { mailboxName } from '../data/mailboxes';
import { planList, sectionSpec, type ListPlan } from '../data/list';
import { whereOf, type Email } from '../data/types';
import { MAIL_FIELDS } from '../query/fields';
import { suggestMailValues } from '../query/suggest';
import { go, type MailRoute } from '../state/route';
import { listSelection, mailView, refsFor, rowKey } from '../state/context';
import { foldedGroups, listSettings, lookPrefs, setFolded, tagRefs } from '../state/prefs';
import type { ListAction, SortChoice, Density, RowShape } from '../settings/defs';
import { buildItems, findCode, type ListItem, type Slot } from './model';
import { MailGrid, type GridHeaderItem, type GridRowItem, type GridSwipe, type MailGridProps } from './MailGrid';
import { MailRow, rowHeight, type RowCommand, type RowEnv } from './MailRow';
import { membersOf, threadsVersion, useVisibleThreads } from './threads';

interface SlotSpec {
  readonly account: string;
  readonly section: 'pinned' | 'unread' | 'rest' | null;
  readonly spec: QuerySpec;
}

function slotSpecs(plan: ListPlan | null): SlotSpec[] {
  if (!plan) return [];
  return plan.parts.flatMap((part): SlotSpec[] =>
    plan.sections.length
      ? [...plan.sections, 'rest' as const].map((section) => ({ account: part.account, section, spec: sectionSpec(part.spec, section, plan.sections) }))
      : [{ account: part.account, section: null, spec: part.spec }],
  );
}

/** Live queries for several specs at once (views across accounts, inbox sections). */
function useLiveQueries(specs: readonly QuerySpec[]): readonly LiveQuery[] {
  const key = JSON.stringify(specs);
  const queries = useMemo(() => specs.map((spec) => getEngine().query(spec)), [key]);
  useLayoutEffect(() => () => queries.forEach((query) => query.close()), [queries]);
  return queries;
}

const ACTION_IDS: Readonly<Record<ListAction, string | null>> = {
  archive: 'mail.archive',
  delete: 'mail.delete',
  read: 'mail.toggleRead',
  star: 'mail.toggleStar',
  spam: 'mail.spam',
  tag: 'mail.tag',
  pin: 'mail.togglePin',
  snooze: 'mail.snooze',
  move: 'mail.move',
  none: null,
};

const SWIPE: Readonly<Record<ListAction, { icon: string; tone: GridSwipe['tone'] } | null>> = {
  archive: { icon: 'archive', tone: 'success' },
  delete: { icon: 'trash', tone: 'error' },
  read: { icon: 'mail-open', tone: 'info' },
  star: { icon: 'star', tone: 'warning' },
  spam: { icon: 'shield-alert', tone: 'warning' },
  tag: { icon: 'tag', tone: 'info' },
  pin: { icon: 'pin', tone: 'info' },
  snooze: { icon: 'clock', tone: 'warning' },
  move: { icon: 'folder-input', tone: 'neutral' },
  none: null,
};

/** Run one of Mail's actions on rows (a hover button, a swipe, a menu). */
export function runOn(actionId: string, keys: readonly string[]): Promise<boolean> {
  const def = getAction(actionId);
  if (!def) return Promise.resolve(false);
  return runAction(def, { ...actionContext.value, selection: refsFor(keys) });
}

function emptyFor(plan: ListPlan | null, route: MailRoute): { icon: string; title: MessageKey; body?: MessageKey } {
  if (plan?.searching) return { icon: 'search-x', title: 'mail.empty.search', body: 'mail.empty.searchHint' };
  switch (plan?.role) {
    case 'inbox':
      return { icon: 'party-popper', title: 'mail.empty.inbox', body: 'mail.empty.inboxHint' };
    case 'trash':
      return { icon: 'trash', title: 'mail.empty.trash' };
    case 'junk':
      return { icon: 'shield-check', title: 'mail.empty.junk' };
    case 'drafts':
      return { icon: 'square-pen', title: 'mail.empty.drafts' };
    case 'sent':
      return { icon: 'send', title: 'mail.empty.sent' };
    default:
      return { icon: route.view?.startsWith('tag:') ? 'tag' : 'inbox', title: 'mail.empty.folder' };
  }
}

function groupLabel(key: string, date?: PlainDate): string {
  if (key === 'weekday' && date) return formatDate(date, { weekday: 'long' });
  return t(`mail.group.${key}` as MessageKey);
}

export interface ListPaneProps {
  readonly route: MailRoute;
  readonly accounts: readonly MailAccount[];
  readonly sets: ReadonlyMap<string, MailboxSet>;
  readonly me: ReadonlySet<string>;
  readonly onMenu: () => void;
  readonly onCompose: () => void;
}

/** What the actions act on: the ticked rows, else the open message. */
function actionKeys(selected: ReadonlySet<string>, openKey: string | null): string[] {
  if (selected.size) return [...selected];
  return openKey ? [openKey] : [];
}

/** The ticked rows when this row is one of them, else just this row. */
const keysFor = (selection: Selection, item: GridRowItem): string[] => (selection.isSelected(item.key) ? [...selection.selected.peek()] : [item.key]);

/** What a visible stretch of the list needs loaded, per slot (-1: the merged list), and the row keys in it. */
function rangeNeeds(items: readonly ListItem[], first: number, last: number): { want: Map<number, [number, number]>; keys: string[] } {
  const want = new Map<number, [number, number]>();
  const keys: string[] = [];
  for (const item of items.slice(first, last + 1)) {
    if (item.kind === 'row' || item.kind === 'member') keys.push(rowKey(item.account, item.id));
    if (item.kind !== 'row' && item.kind !== 'hole') continue;
    const at = item.kind === 'hole' ? item.position : item.index;
    const range = want.get(item.slot);
    want.set(item.slot, range ? [Math.min(range[0], at), Math.max(range[1], at)] : [at, at]);
  }
  return { want, keys };
}

/** Copy a sign-in code found in a message's subject or preview. */
function copyCode(item: GridRowItem): void {
  const email = getEngine().record<Email>(whereOf(item.account, 'Email'), item.id).peek();
  const code = email ? findCode(email.subject ?? '', email.preview ?? '', null) : null;
  if (!code) return;
  void navigator.clipboard?.writeText(code).then(
    () => toast({ message: t('mail.list.codeCopied', { code }), tone: 'success' }),
    () => toast({ message: t('mail.list.copyFailed'), tone: 'error' }),
  );
}

/** Rows dragged onto a folder (or out of Aird): entity refs, and a line of text. */
function dragRows(keys: readonly string[], event: DragEvent): void {
  const data = event.dataTransfer;
  if (!data) return;
  data.setData('application/x-aird-entities+json', JSON.stringify({ refs: refsFor(keys) }));
  data.setData('text/plain', t('mail.drag.count', { count: keys.length }));
  data.effectAllowed = 'copyMove';
}

/** Unread conversations in the folder shown (one folder only, not a search). */
function unreadIn(plan: ListPlan | null, sets: ReadonlyMap<string, MailboxSet>): number | undefined {
  const part = plan && !plan.searching && plan.parts.length === 1 ? plan.parts[0] : undefined;
  if (!part?.folder) return undefined;
  return sets.get(part.account)?.byId.get(part.folder)?.unreadThreads;
}

const SORTS = ['newest', 'oldest', 'unread', 'starred', 'sender', 'subject', 'size'] as const satisfies readonly SortChoice[];
const DENSITIES = ['xcompact', 'compact', 'regular', 'nopics', 'comfortable'] as const satisfies readonly Density[];
const SHAPES = ['stacked', 'oneline', 'columns'] as const satisfies readonly RowShape[];

/** The view options menu: conversations, grouping, preview, density, row shape and sort order. */
function viewMenu(): MenuEntry[] {
  const settings = listSettings();
  const look = lookPrefs();
  const toggle = (id: string, label: MessageKey, key: string, on: boolean): MenuEntry => ({ id, label: t(label), checked: on, run: () => void setSetting(key, !on) });
  return [
    toggle('conversations', 'mail.list.conversations', 'mail.conversations', settings.conversations),
    toggle('group', 'mail.list.groupByDate', 'mail.group_by_date', look.groupByDate),
    toggle('preview', 'mail.list.previewText', 'mail.preview_text', look.preview),
    toggle('pinned', 'mail.list.pinnedOnTop', 'mail.pinned_on_top', settings.pinnedOnTop),
    toggle('unreadFirst', 'mail.list.unreadFirst', 'mail.unread_first', settings.unreadFirst),
    { kind: 'separator' },
    {
      id: 'density',
      label: t('mail.list.density'),
      items: DENSITIES.map((value) => ({ id: `density-${value}`, label: t(`mail.density.${value}`), checked: look.density === value, run: () => void setSetting('mail.density', value) })),
    },
    {
      id: 'shape',
      label: t('mail.list.rowShape'),
      items: SHAPES.map((value) => ({ id: `shape-${value}`, label: t(`mail.shape.${value}`), checked: look.shape === value, run: () => void setSetting('mail.row_shape', value) })),
    },
    {
      id: 'sort',
      label: t('mail.list.sortBy'),
      items: SORTS.map((choice) => ({ id: `sort-${choice}`, label: t(`mail.sort.${choice}`), checked: settings.sort === choice, run: () => void setSetting('mail.sort', choice) })),
    },
  ];
}

function rowEnv(plan: ListPlan | null, route: MailRoute, sets: ReadonlyMap<string, MailboxSet>, phone: boolean, me: ReadonlySet<string>, run: RowEnv['run']): RowEnv {
  const settings = listSettings();
  const look = lookPrefs();
  return {
    conversations: settings.conversations,
    role: plan?.role ?? null,
    density: look.density,
    shape: phone ? 'stacked' : look.shape,
    preview: look.preview,
    tagTint: look.tagTint,
    tags: tagRefs(),
    me,
    showFolders: !!plan?.searching || (plan?.parts.length ?? 0) > 1 || !!route.view,
    folderName: (account, id) => {
      const box = sets.get(account)?.byId.get(id);
      return box && box.role !== 'inbox' ? mailboxName(box) : null;
    },
    currentFolder: plan?.parts[0]?.folder ?? null,
    hoverActions: phone ? [] : look.hoverActions,
    hoverStyle: look.hoverStyle,
    now: Date.now(),
    run,
  };
}

interface BulkProps {
  readonly count: number;
  readonly listed: readonly string[];
  readonly total: number;
  readonly selection: Selection;
  readonly phone: boolean;
}

/** With rows ticked: how many, "select all loaded", and the actions for them. */
function BulkBar({ count, listed, total, selection, phone }: BulkProps) {
  const bulk = useActions({ bulk: true, section: 'mail' });
  const room = phone ? 3 : 7;
  const allTicked = listed.length > 0 && count >= listed.length;
  return (
    <div class="mail-bulk" role="toolbar" aria-label={t('mail.bulk.label')}>
      <IconButton icon="x" label={t('mail.bulk.clear')} onClick={() => selection.clear()} />
      <span class="mail-bulk-count" aria-live="polite">
        {t('mail.bulk.count', { count })}
      </span>
      {!allTicked && total > count ? (
        <Button size="xs" variant="link" onClick={() => selection.selectAll(listed)}>
          {t('mail.bulk.selectLoaded', { count: listed.length })}
        </Button>
      ) : null}
      <span class="mail-bulk-actions">
        {bulk.slice(0, room).map((action) => (
          <IconButton key={action.def.id} icon={action.def.icon ?? 'circle'} label={action.label} shortcut={action.keys.join(' ')} busy={action.running} onClick={() => action.run()} />
        ))}
        {bulk.length > room ? (
          <MenuButton
            label={t('mail.bulk.more')}
            entries={bulk.slice(room).map((action) => ({ id: action.def.id, label: action.label, icon: action.def.icon, danger: action.def.danger, run: () => void action.run() }))}
          />
        ) : null}
      </span>
    </div>
  );
}

interface ListBarProps {
  readonly title: string;
  readonly unread: number | undefined;
  readonly stale: boolean;
  readonly listed: readonly string[];
  readonly selection: Selection;
  readonly queries: readonly LiveQuery[];
  readonly phone: boolean;
  readonly onCompose: () => void;
}

/** With nothing ticked: tick all, the list's name and unread count, refresh, view options. */
function ListBar({ title, unread, stale, listed, selection, queries, phone, onCompose }: ListBarProps) {
  return (
    <div class="mail-list-bar">
      <span class="mail-list-check">
        <button type="button" class="kit-row-check" role="checkbox" aria-checked="false" aria-label={t('mail.bulk.selectAll')} disabled={!listed.length} onClick={() => selection.selectAll(listed)} />
      </span>
      <h1 class="mail-list-title">
        <span class="truncate">{title}</span>
        {unread ? <span class="mail-list-unread">{t('mail.list.unreadCount', { count: unread })}</span> : null}
      </h1>
      {stale ? (
        <span class="mail-stale" title={t('mail.list.staleHint')}>
          {t('mail.list.stale')}
        </span>
      ) : null}
      <IconButton
        icon="refresh-cw"
        label={t('mail.list.refresh')}
        onClick={async () => {
          queries.forEach((query) => query.refresh());
          await new Promise((resolve) => setTimeout(resolve, 400));
        }}
      />
      <MenuButton icon="sliders-horizontal" label={t('mail.list.viewOptions')} entries={viewMenu()} />
      {phone ? <IconButton icon="square-pen" label={t('mail.compose.new')} onClick={onCompose} variant="primary" /> : null}
    </div>
  );
}

/** Search terms the list couldn't use. */
function SearchProblems({ plan }: Readonly<{ plan: ListPlan | null }>) {
  if (!plan?.problems.length) return null;
  const terms = plan.problems.map((problem) => (problem.field ? `${problem.field}:${problem.value}` : problem.value)).join(', ');
  return (
    <div class="mail-problems" role="status">
      {t('mail.search.unsupported', { terms })}
    </div>
  );
}

function GroupHeader({ item }: Readonly<{ item: GridHeaderItem }>) {
  return (
    <span class="mail-header-label">
      <span class={cx('mail-fold', item.folded && 'mail-fold-closed')} aria-hidden="true">
        ▾
      </span>
      <span>{item.label}</span>
      {item.count === null ? null : <span class="mail-header-count">{item.count}</span>}
    </span>
  );
}

interface BodyProps {
  readonly failed: { readonly error?: { readonly message: string } | null } | undefined;
  readonly loading: boolean;
  readonly height: number;
  readonly grid: MailGridProps;
  readonly onRetry: () => void;
}

/** The list itself, or why it isn't there yet. */
/** Column titles over the "columns" row shape; each sorts the list by its column. */
const COLUMNS: readonly { readonly id: string; readonly label: MessageKey; readonly sorts: readonly SortChoice[] }[] = [
  { id: 'who', label: 'mail.columns.from', sorts: ['sender'] },
  { id: 'subject', label: 'mail.columns.subject', sorts: ['subject'] },
  { id: 'size', label: 'mail.columns.size', sorts: ['size'] },
  { id: 'date', label: 'mail.columns.received', sorts: ['newest', 'oldest'] },
];

function ColumnsHead() {
  const sort = listSettings().sort;
  return (
    <div class="mail-columns-head" role="group" aria-label={t('mail.columns.label')}>
      <span class="mail-columns-lead" aria-hidden="true" />
      {COLUMNS.map((column) => {
        const active = column.sorts.includes(sort);
        // Received flips between newest and oldest first; the others sort one way.
        const next = column.id === 'date' && sort === 'newest' ? 'oldest' : (column.sorts[0] ?? 'newest');
        const label = t(column.label);
        return (
          <button
            key={column.id}
            type="button"
            class={cx('mail-columns-cell', `mail-columns-${column.id}`, active && 'mail-columns-active')}
            aria-pressed={active}
            title={t('mail.columns.sortBy', { column: label })}
            onClick={() => void setSetting('mail.sort', next)}
          >
            <span class="truncate">{label}</span>
            {active && column.id === 'date' ? <Icon name={sort === 'oldest' ? 'arrow-up' : 'arrow-down'} size={12} /> : null}
          </button>
        );
      })}
    </div>
  );
}

function ListBody({ failed, loading, height, grid, onRetry }: BodyProps) {
  if (failed) return <ErrorState title={t('mail.list.failed')} body={failed.error?.message} onRetry={onRetry} />;
  if (!loading) return <MailGrid {...grid} />;
  return (
    <div class="mail-list-loading" aria-busy="true" aria-label={t('mail.list.loading')}>
      {Array.from({ length: 8 }, (_, index) => (
        <div key={index} class="mail-hole-cell" style={{ height: `${height}px` }}>
          <span class="mail-hole-bar w-1/4" />
          <span class="mail-hole-bar w-2/3" />
        </div>
      ))}
    </div>
  );
}

let rowsMarked = false;

/** Mark when the list first shows mail on this page (e2e checks the cached inbox shows within 300 ms of start). */
function useFirstRowsMark(shown: boolean): void {
  useEffect(() => {
    if (!shown || rowsMarked || typeof performance === 'undefined') return;
    rowsMarked = true;
    performance.mark('aird:mail:rows');
  }, [shown]);
}

/** Keep the actions' context and the screen state (what's listed, what's open) current. */
function useListState(route: MailRoute, plan: ListPlan | null, accounts: readonly MailAccount[], selection: Selection, listed: readonly string[], openKey: string | null): void {
  const conversations = listSettings().conversations;
  const selected = selection.selected.value;
  useEffect(() => {
    setSelection(refsFor(actionKeys(selected, openKey)));
  }, [selected, openKey]);
  useEffect(() => {
    listSelection.value = selection;
    return () => {
      if (listSelection.value === selection) listSelection.value = null;
    };
  }, [selection]);
  useEffect(() => {
    const account = plan?.account ?? route.account ?? accounts[0]?.id ?? '';
    const open = route.email ? { account: route.emailAccount ?? account, id: route.email } : null;
    mailView.value = { route, account, folder: plan?.parts[0]?.folder ?? null, conversations, listed, open, role: plan?.role ?? null, searching: plan?.searching ?? false };
  }, [route, plan?.account, plan?.parts[0]?.folder, conversations, listed]);
  // The open message follows into the list's cursor (j/k, notifications).
  useEffect(() => {
    if (openKey && listed.includes(openKey) && selection.active.peek() !== openKey) selection.setActive(openKey);
  }, [openKey, listed]);
}

export function ListPane({ route, accounts, sets, me, onMenu, onCompose }: Readonly<ListPaneProps>) {
  const size = useBreakpoint();
  const phone = size === 'phone';
  const settings = listSettings();
  const look = lookPrefs();
  const plan = planList(route, accounts, sets, settings);
  const specs = slotSpecs(plan);
  const queries = useLiveQueries(specs.map((slot) => slot.spec));
  const views = queries.map((query) => query.view.value);
  const [selection] = useState(() => createSelection('multi'));
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const folded = foldedGroups();
  const version = threadsVersion.value;
  const grid = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState<readonly string[]>([]);
  const menu = useContextMenu();
  // Phones always show stacked rows (see rowEnv).
  const shape: RowShape = phone ? 'stacked' : look.shape;
  const height = rowHeight(shape, look.density);
  const merge = (plan?.parts.length ?? 0) > 1;

  const slots: Slot[] = specs.map((slot, index) => ({ section: slot.section, account: slot.account, ids: views[index]?.ids ?? [], total: views[index]?.total ?? null }));
  const engine = getEngine();
  const facts = (account: string, id: string) => {
    const email = engine.record<Email>(whereOf(account, 'Email'), id).peek();
    if (!email) return null;
    const members = settings.conversations ? membersOf(account, id) : [id];
    return { at: email.receivedAt ? Date.parse(email.receivedAt) : null, count: members.length, members };
  };
  const items: ListItem[] = useMemo(
    () =>
      buildItems(slots, {
        groupByDate: look.groupByDate && (plan?.byDate ?? true) && !plan?.searching,
        folded,
        expanded,
        facts,
        label: groupLabel,
        merge,
      }),
    // Rebuild when ids, totals, folding, expansion or loaded threads change.
    [JSON.stringify(slots.map((slot) => [slot.ids.length, slot.total, slot.ids[0], slot.ids.at(-1)])), views, folded, expanded, version, look.groupByDate, merge],
  );

  const loading = !plan || views.some((view) => view.status === 'loading' && !view.ids.length);
  const failed = views.find((view) => view.status === 'error' && !view.ids.length);
  const listed = useMemo(() => items.filter((item): item is GridRowItem => item.kind === 'row' || item.kind === 'member').map((item) => item.key), [items]);
  const openKey = route.email ? rowKey(route.emailAccount ?? plan?.account ?? route.account ?? '', route.email) : null;
  useListState(route, plan, accounts, selection, listed, openKey);
  // A new place starts with nothing ticked.
  useEffect(() => {
    selection.clear();
    setExpanded(new Set());
  }, [route.account, route.box, route.view, route.q, route.scope]);
  useVisibleThreads(visible, settings.conversations);
  useFirstRowsMark(!loading && listed.length > 0);

  const onRange = (first: number, last: number) => {
    const { want, keys } = rangeNeeds(items, first, last);
    for (const [slot, [from, to]] of want) {
      if (slot === -1) queries.forEach((query) => query.show(0, last + 30));
      else queries[slot]?.show(from, to + 30);
    }
    setVisible((old) => (old.join('|') === keys.join('|') ? old : keys));
  };

  const open = (item: GridRowItem, how: 'click' | 'key' | 'double') => {
    const account = plan?.account ?? route.account;
    go(route, { email: item.id, emailAccount: item.account === account ? null : item.account, reader: how === 'double' ? 'full' : route.reader, compose: null });
  };

  const toggleExpand = (key: string, want?: boolean) => {
    setExpanded((old) => {
      const next = new Set(old);
      if (want ?? !old.has(key)) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const run = (command: RowCommand, item: GridRowItem) => {
    if (command === 'expand') toggleExpand(item.key);
    else if (command === 'copyCode') copyCode(item);
    else {
      const id = command === 'unread' ? 'mail.toggleRead' : ACTION_IDS[command];
      if (id) void runOn(id, selection.count.peek() > 1 ? keysFor(selection, item) : [item.key]);
    }
  };

  const swipeFor = (choice: ListAction): GridSwipe | null => {
    const shown = SWIPE[choice];
    const id = ACTION_IDS[choice];
    if (!shown || !id) return null;
    return { label: t(`mail.action.${choice}`), icon: shown.icon, tone: shown.tone, run: (item) => runOn(id, [item.key]) };
  };

  const env = rowEnv(plan, route, sets, phone, me, run);
  const count = selection.selected.value.size;
  const title = plan?.title ?? t('mail.title');
  const total = slots.reduce((sum, slot) => sum + (slot.total ?? 0), 0);
  const empty = emptyFor(plan, route);
  const showMenu = (item: GridRowItem, at: { x: number; y: number } | HTMLElement) => {
    const entries = contextEntries(keysFor(selection, item));
    if (at instanceof HTMLElement) menu.openFrom(at, entries, t('mail.list.rowMenu'));
    else menu.openAt(at, entries, t('mail.list.rowMenu'));
  };

  return (
    <div class="mail-list-pane" data-density={look.density} data-shape={shape}>
      <div class="mail-list-head">
        {size === 'desktop' ? null : <IconButton icon="menu" label={t('mail.sidebar.open')} onClick={onMenu} />}
        <QueryInput
          class="mail-search"
          label={t('mail.search.label')}
          placeholder={t('mail.search.placeholder')}
          value={route.q}
          onValue={() => undefined}
          onSubmit={(text) => go(route, { q: text.trim(), email: null, emailAccount: null })}
          fields={MAIL_FIELDS}
          suggest={suggestMailValues}
          chips={false}
          size="sm"
        />
      </div>
      {count > 0 ? (
        <BulkBar count={count} listed={listed} total={total} selection={selection} phone={phone} />
      ) : (
        <ListBar title={title} unread={unreadIn(plan, sets)} stale={views.some((view) => view.stale)} listed={listed} selection={selection} queries={queries} phone={phone} onCompose={onCompose} />
      )}
      <SearchProblems plan={plan} />
      {shape === 'columns' && !loading && !failed ? <ColumnsHead /> : null}
      <ListBody
        failed={failed}
        loading={loading}
        height={height}
        onRetry={() => queries.forEach((query) => query.refresh())}
        grid={{
          items,
          selection,
          label: title,
          rowHeight: height,
          total: total || null,
          gridRef: (el) => {
            grid.current = el;
          },
          renderRow: (item, state) => <MailRow item={item} state={state} env={env} />,
          renderHeader: (item) => <GroupHeader item={item} />,
          onOpen: open,
          onExpand: (key, isOpen) => toggleExpand(key, isOpen),
          onFold: (key, isFolded) => setFolded(key, isFolded),
          onContextMenu: showMenu,
          onDragStart: (item, event) => dragRows(keysFor(selection, item), event),
          swipe: { start: swipeFor(look.swipeStart), end: swipeFor(look.swipeEnd) },
          onRange,
          empty: <EmptyState icon={empty.icon} title={t(empty.title)} body={empty.body ? t(empty.body) : undefined} />,
        }}
      />
      {menu.element}
    </div>
  );
}

/** The row menu: every Mail action that applies to these rows. */
function contextEntries(keys: readonly string[]): MenuEntry[] {
  const ctx = { ...actionContext.value, selection: refsFor(keys) };
  const ids = ['mail.reply', 'mail.replyAll', 'mail.forward', null, 'mail.archive', 'mail.delete', 'mail.toggleRead', 'mail.toggleStar', 'mail.togglePin', 'mail.snooze', 'mail.move', 'mail.tag', 'mail.spam', null, 'mail.mute', 'mail.blockSender', 'mail.filterLike', 'mail.openNewWindow', 'mail.download', 'mail.print'];
  const entries: MenuEntry[] = [];
  for (const id of ids) {
    if (id === null) {
      if (entries.length && entries.at(-1)?.kind !== 'separator') entries.push({ kind: 'separator' });
      continue;
    }
    const def = getAction(id);
    if (!def) continue;
    let ok = false;
    try {
      ok = def.when(ctx);
    } catch {
      ok = false;
    }
    if (!ok) continue;
    entries.push({ id, label: t(def.label), icon: def.icon, danger: def.danger, run: () => void runAction(def, ctx) });
  }
  return entries;
}

/** Remember what was searched (on this device) for the search box's history. */
export function rememberSearch(text: string): void {
  const value = text.trim();
  if (!value) return;
  const recent = getSetting<readonly string[]>('mail.recent_searches') ?? [];
  void setSetting('mail.recent_searches', [value, ...recent.filter((item) => item !== value)].slice(0, 12));
}
