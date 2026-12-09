// The kit gallery. Each block shows one component in its states, so a change
// to the kit can be checked in every theme, at phone width, and in Simple mode.
import type { ComponentChildren } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import type { SearchHit, SearchProvider } from '@contracts/search';
import type { PersonRef } from '@contracts/wire.generated';
import { Avatar, AvatarStack } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { Chip, TagChip } from '@kit/chip';
import { DateField, type PlainDate, type PlainTime, TimeField } from '@kit/datetime';
import { confirmDialog, Dialog, promptDialog } from '@kit/dialog';
import { Check, RadioGroup, SearchField, Select, TextArea, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Panes } from '@kit/layout';
import { createSelection, RowCheck, VirtualList } from '@kit/list';
import { MenuButton, type MenuEntry, useContextMenu } from '@kit/menu';
import { PersonName } from '@kit/person';
import { Picker } from '@kit/picker';
import { EmptyState, ErrorState, OfflineBanner, Skeleton, Spinner } from '@kit/states';
import { TabPanel, Tabs } from '@kit/tabs';
import { toast } from '@kit/toast';
import { TAG_COLORS, THEMES } from '@kit/tokens';
import { Tooltip } from '@kit/tooltip';
import { Tree, type TreeNode } from '@kit/tree';
import { commonFields, parseQuery, printQuery, QueryInput } from '@query';
import type { ValueSuggester } from '@query';
import { openCommandBar, t } from '@shell';


const PEOPLE: readonly PersonRef[] = [
  { name: 'Ana Lima', email: 'ana@staging.test', username: 'ana' },
  { name: 'Ben Ray', email: 'ben@staging.test', username: 'ben' },
  { name: 'Cleo Park', email: 'cleo@staging.test', username: 'cleo' },
  { name: 'Dev Mehta', email: 'dev@staging.test' },
  { email: 'newsletter@example.com' },
];

const peopleProvider: SearchProvider = {
  id: 'devkit-people',
  section: 'devkit',
  label: 'devkit.people',
  search: async (_query, text, { signal }) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (signal.aborted) return [];
    const needle = text.toLowerCase();
    return PEOPLE.filter((person) => `${person.name ?? ''} ${person.email ?? ''}`.toLowerCase().includes(needle)).map((person) => ({
      ref: { kind: 'person', id: person.email ?? '' },
      title: person.name ?? person.email ?? '',
      subtitle: person.name ? person.email : undefined,
      icon: 'user',
    }));
  },
};

const TREE: readonly TreeNode[] = [
  { id: 'inbox', label: 'Inbox', icon: 'inbox', badge: 12 },
  {
    id: 'projects',
    label: 'Projects',
    icon: 'folder',
    children: [
      { id: 'alpha', label: 'Alpha', icon: 'folder', badge: 2 },
      { id: 'beta', label: 'Beta', icon: 'folder', children: [{ id: 'beta-notes', label: 'Notes', icon: 'folder' }] },
    ],
  },
  { id: 'sent', label: 'Sent', icon: 'send' },
  { id: 'archive', label: 'Archive', icon: 'archive' },
  { id: 'trash', label: 'Trash', icon: 'trash', disabled: true },
];

interface Row {
  id: string;
  from: PersonRef;
  subject: string;
  at: string;
}

function makeRows(count: number): Row[] {
  return Array.from({ length: count }, (_, index) => {
    const from = PEOPLE[index % PEOPLE.length] ?? {};
    return { id: `row-${index}`, from, subject: `Message number ${index + 1}`, at: `${(index % 12) + 1}:${String(index % 60).padStart(2, '0')}` };
  });
}

function Block({ title, children }: Readonly<{ title: string; children: ComponentChildren }>) {
  return (
    <section class="devkit-block">
      <h2 class="devkit-block-title">{title}</h2>
      <div class="devkit-block-body">{children}</div>
    </section>
  );
}

function looksLikeEmail(value: string): boolean {
  const parts = value.split('@');
  return parts.length === 2 && !!parts[0] && (parts[1] ?? '').includes('.') && !/\s/.test(value);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ButtonsBlock() {
  const [starred, setStarred] = useState(false);
  return (
    <Block title={t('devkit.buttons')}>
      <div class="devkit-row">
        <Button variant="primary" icon="send" onClick={() => wait(900)}>
          {t('devkit.saves')}
        </Button>
        <Button variant="secondary" onClick={() => wait(900).then(() => Promise.reject(new Error('demo')))}>
          {t('devkit.fails')}
        </Button>
        <Button variant="soft" icon="archive">
          {t('devkit.soft')}
        </Button>
        <Button variant="ghost">{t('devkit.ghost')}</Button>
        <Button variant="danger" icon="trash">
          {t('devkit.danger')}
        </Button>
        <Button variant="link">{t('devkit.link')}</Button>
        <Button disabled>{t('devkit.disabled')}</Button>
        <Button busy>{t('devkit.busy')}</Button>
      </div>
      <div class="devkit-row">
        <Button size="xs">XS</Button>
        <Button size="sm">SM</Button>
        <Button size="md">MD</Button>
        <Button size="lg">LG</Button>
        <IconButton icon="star" label={t('devkit.star')} shortcut="S" pressed={starred} onClick={() => setStarred(!starred)} />
        <IconButton icon="bell" label={t('devkit.notifications')} badge={3} />
        <IconButton icon="refresh" label={t('devkit.refresh')} onClick={() => wait(700)} />
      </div>
    </Block>
  );
}

function FeedbackBlock() {
  return (
    <Block title={t('devkit.feedback')}>
      <div class="devkit-row">
        <Button onClick={() => toast(t('devkit.toastSaved'))}>{t('devkit.toast')}</Button>
        <Button onClick={() => toast({ message: t('devkit.toastArchived'), undo: () => wait(300) })}>{t('devkit.toastUndo')}</Button>
        <Button onClick={() => toast({ message: t('devkit.toastFailed'), tone: 'error', action: { label: t('core.action.retry'), run: () => undefined } })}>
          {t('devkit.toastError')}
        </Button>
        <Button onClick={() => toast({ message: t('devkit.toastSent'), tone: 'success' })}>{t('devkit.toastSuccess')}</Button>
      </div>
      <OfflineBanner offline pending={2} />
      <div class="devkit-grid">
        <div class="devkit-card">
          <EmptyState icon="inbox" title={t('devkit.emptyTitle')} body={t('devkit.emptyBody')} action={<Button size="sm">{t('devkit.compose')}</Button>} />
        </div>
        <div class="devkit-card">
          <ErrorState body={t('devkit.errorBody')} onRetry={() => wait(800)} />
        </div>
        <div class="devkit-card">
          <Skeleton avatar lines={3} />
          <Skeleton lines={2} />
          <div class="flex justify-center p-2">
            <Spinner />
          </div>
        </div>
      </div>
    </Block>
  );
}

function OverlaysBlock() {
  const [dialog, setDialog] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [snoozeDay, setSnoozeDay] = useState<PlainDate | null>(null);
  const [snoozeAt, setSnoozeAt] = useState<PlainTime | null>({ hour: 8, minute: 0 });
  const [compact, setCompact] = useState(true);
  const context = useContextMenu();
  const entries: MenuEntry[] = [
    { kind: 'heading', label: t('devkit.actions') },
    { id: 'reply', label: t('devkit.reply'), icon: 'reply', shortcut: 'R', run: () => toast(t('devkit.reply')) },
    { id: 'archive', label: t('devkit.archive'), icon: 'archive', shortcut: 'E', run: () => toast(t('devkit.archive')) },
    {
      id: 'move',
      label: t('devkit.moveTo'),
      icon: 'folder-open',
      items: [
        { id: 'work', label: 'Work', icon: 'folder', run: () => toast('Work') },
        { id: 'home', label: 'Home', icon: 'folder', run: () => toast('Home') },
      ],
    },
    { kind: 'separator' },
    { id: 'compact', label: t('devkit.compact'), checked: compact, run: () => setCompact(!compact) },
    { id: 'delete', label: t('devkit.delete'), icon: 'trash', danger: true, run: () => toast(t('devkit.delete')) },
    { id: 'disabled', label: t('devkit.disabled'), icon: 'ban', disabled: true },
  ];
  return (
    <Block title={t('devkit.overlays')}>
      <div class="devkit-row">
        <MenuButton entries={entries} label={t('devkit.moreActions')} />
        <MenuButton entries={entries} label={t('devkit.sortBy')} icon="arrow-up-down" variant="soft">
          {t('devkit.sortBy')}
        </MenuButton>
        <Button onClick={() => setDialog(true)}>{t('devkit.openDialog')}</Button>
        <Button onClick={() => setSheet(true)}>{t('devkit.openSheet')}</Button>
        <Button
          onClick={async () => {
            const ok = await confirmDialog({ title: t('devkit.confirmTitle'), body: t('devkit.confirmBody'), confirmLabel: t('devkit.delete'), danger: true });
            toast(ok ? t('devkit.confirmed') : t('devkit.cancelled'));
          }}
        >
          {t('devkit.confirm')}
        </Button>
        <Button
          onClick={async () => {
            const name = await promptDialog({ title: t('devkit.promptTitle'), label: t('devkit.name'), validate: (text) => (text.trim() ? null : t('devkit.nameNeeded')) });
            if (name) toast(name);
          }}
        >
          {t('devkit.prompt')}
        </Button>
        <Tooltip label={t('devkit.tooltipText')}>
          <span class="devkit-hint" tabIndex={0}>
            {t('devkit.hoverMe')}
          </span>
        </Tooltip>
      </div>
      <div
        class="devkit-context"
        onContextMenu={(event) => {
          event.preventDefault();
          context.openAt({ x: event.clientX, y: event.clientY }, entries, t('devkit.actions'));
        }}
      >
        {t('devkit.rightClick')}
      </div>
      {context.element}
      <Dialog
        open={dialog}
        onClose={() => setDialog(false)}
        title={t('devkit.dialogTitle')}
        description={t('devkit.dialogBody')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog(false)}>
              {t('core.action.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() =>
                wait(600).then(() => {
                  setDialog(false);
                  toast(t('devkit.snoozed'));
                })
              }
            >
              {t('devkit.save')}
            </Button>
          </>
        }
      >
        {/* Pickers inside a dialog: their popovers must open above it. */}
        <div class="flex gap-2">
          <DateField label={t('devkit.date')} value={snoozeDay} onValue={setSnoozeDay} class="flex-1" />
          <TimeField label={t('devkit.time')} value={snoozeAt} onValue={setSnoozeAt} class="w-36" />
        </div>
      </Dialog>
      <Dialog open={sheet} onClose={() => setSheet(false)} title={t('devkit.sheetTitle')} variant="sheet">
        <div class="flex flex-col gap-1">
          {entries.slice(1, 4).map((entry) =>
            entry.kind === undefined ? (
              <Button key={entry.id} variant="ghost" icon={entry.icon} class="justify-start" onClick={() => setSheet(false)}>
                {entry.label}
              </Button>
            ) : null,
          )}
        </div>
      </Dialog>
    </Block>
  );
}

function InputsBlock() {
  const [text, setText] = useState('');
  const [password, setPassword] = useState('hunter22');
  const [search, setSearch] = useState('');
  const [notes, setNotes] = useState('');
  const [agree, setAgree] = useState(true);
  const [notify, setNotify] = useState(false);
  const [density, setDensity] = useState<'comfortable' | 'compact'>('comfortable');
  const [sort, setSort] = useState<'newest' | 'oldest'>('newest');
  const [due, setDue] = useState<PlainDate | null>(null);
  const [start, setStart] = useState<PlainTime | null>({ hour: 9, minute: 0 });
  const [end, setEnd] = useState<PlainTime | null>({ hour: 10, minute: 0 });
  const [to, setTo] = useState<readonly SearchHit[]>([]);
  return (
    <Block title={t('devkit.inputs')}>
      <div class="devkit-grid">
        <TextField label={t('devkit.name')} value={text} onValue={setText} hint={t('devkit.nameHint')} clearable />
        <TextField label={t('devkit.email')} type="email" value="not-an-address" onValue={() => undefined} error={t('devkit.emailError')} icon="at-sign" />
        <TextField label={t('devkit.password')} type="password" value={password} onValue={setPassword} />
        <SearchField label={t('devkit.search')} value={search} onValue={setSearch} placeholder={t('devkit.searchPlaceholder')} />
        <TextArea label={t('devkit.notes')} value={notes} onValue={setNotes} hint={t('devkit.notesHint')} />
        <Select
          label={t('devkit.sortBy')}
          value={sort}
          onChange={setSort}
          options={[
            { value: 'newest', label: t('devkit.newest') },
            { value: 'oldest', label: t('devkit.oldest') },
          ]}
        />
        <DateField label={t('devkit.due')} value={due} onValue={setDue} hint={t('devkit.dueHint')} />
        <div class="flex gap-2">
          <TimeField label={t('devkit.starts')} value={start} onValue={setStart} class="flex-1" />
          <TimeField label={t('devkit.ends')} value={end} onValue={setEnd} durationFrom={start} class="flex-1" />
        </div>
        <Picker
          label={t('devkit.to')}
          providers={[peopleProvider]}
          multiple
          value={to}
          onChange={setTo}
          placeholder={t('devkit.toPlaceholder')}
          freeEntry={(value) => (looksLikeEmail(value) ? { ref: { kind: 'person', id: value }, title: value, icon: 'at-sign' } : null)}
        />
        <div class="flex flex-col gap-3">
          <Check label={t('devkit.agree')} description={t('devkit.agreeHint')} checked={agree} onChange={setAgree} />
          <Check label={t('devkit.notifications')} checked={notify} onChange={setNotify} variant="switch" />
          <Check label={t('devkit.partly')} checked={false} indeterminate onChange={() => undefined} />
          <RadioGroup
            label={t('devkit.density')}
            value={density}
            onChange={setDensity}
            options={[
              { value: 'comfortable', label: t('devkit.comfortable') },
              { value: 'compact', label: t('devkit.compactDensity') },
            ]}
          />
        </div>
      </div>
    </Block>
  );
}

function CollectionsBlock() {
  const rows = useMemo(() => makeRows(10_000), []);
  const [selection] = useState(() => createSelection('multi'));
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set(['projects']));
  const [folder, setFolder] = useState<string | null>('inbox');
  const [tab, setTab] = useState('list');
  return (
    <Block title={t('devkit.collections')}>
      <Tabs
        idBase="devkit-tabs"
        label={t('devkit.collections')}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'list', label: t('devkit.list'), icon: 'inbox', badge: rows.length },
          { id: 'tree', label: t('devkit.tree'), icon: 'folder' },
          { id: 'off', label: t('devkit.disabled'), disabled: true },
        ]}
      />
      <TabPanel idBase="devkit-tabs" id="list" active={tab === 'list'}>
        <p class="devkit-note">{t('devkit.selected', { count: selection.count.value })}</p>
        <div class="devkit-list">
          <VirtualList
            items={rows}
            getKey={(row) => row.id}
            estimateSize={56}
            label={t('devkit.list')}
            selection={selection}
            onOpen={(row) => toast(row.subject)}
            swipe={{
              start: { label: t('devkit.archive'), icon: 'archive', tone: 'success', run: (row) => toast(`${t('devkit.archive')}: ${row.subject}`) },
              end: { label: t('devkit.delete'), icon: 'trash', tone: 'error', run: (row) => toast(`${t('devkit.delete')}: ${row.subject}`) },
            }}
            render={(row, state) => (
              <div class="devkit-list-row">
                <RowCheck checked={state.selected} onToggle={state.toggle} />
                <Avatar person={row.from} size={32} label="" />
                <div class="min-w-0 flex-1">
                  <p class="truncate font-medium">{row.from.name ?? row.from.email}</p>
                  <p class="truncate text-sm text-fg-muted">{row.subject}</p>
                </div>
                <span class="text-xs text-fg-muted">{row.at}</span>
              </div>
            )}
          />
        </div>
      </TabPanel>
      <TabPanel idBase="devkit-tabs" id="tree" active={tab === 'tree'}>
        <div class="max-w-xs">
          <Tree
            nodes={TREE}
            label={t('devkit.tree')}
            expanded={expanded}
            onExpandedChange={setExpanded}
            selected={folder}
            onSelect={setFolder}
            actions={() => <IconButton icon="more" label={t('devkit.moreActions')} size="xs" />}
          />
        </div>
      </TabPanel>
    </Block>
  );
}

function IdentityBlock() {
  return (
    <Block title={t('devkit.identity')}>
      <div class="devkit-row">
        <Avatar person={PEOPLE[0] ?? {}} size={40} presence="online" />
        <Avatar person={PEOPLE[1] ?? {}} size={40} presence="away" />
        <Avatar person={PEOPLE[2] ?? {}} size={40} presence="busy" />
        <Avatar person={PEOPLE[3] ?? {}} size={40} presence="offline" />
        <Avatar person={PEOPLE[4] ?? {}} size={40} />
        <AvatarStack people={PEOPLE} max={3} />
        <PersonName
          person={PEOPLE[0] ?? {}}
          presence="online"
          status={t('devkit.localTime')}
          actions={[
            { id: 'chat', label: t('devkit.chat'), icon: 'message', run: () => toast(t('devkit.chat')) },
            { id: 'mail', label: t('devkit.mail'), icon: 'mail', run: () => toast(t('devkit.mail')) },
            { id: 'call', label: t('devkit.call'), icon: 'phone', run: () => toast(t('devkit.call')) },
          ]}
        />
      </div>
      <div class="devkit-row">
        {TAG_COLORS.map((color) => (
          <TagChip key={color} tag={{ id: color, name: color, color }} onRemove={() => toast(color)} />
        ))}
      </div>
      <div class="devkit-row">
        <Chip label={t('devkit.unread')} icon="mail" selected onClick={() => undefined} />
        <Chip label={t('devkit.hasAttachment')} icon="paperclip" onClick={() => undefined} />
        <Chip label="from:ana" color="blue" onRemove={() => undefined} />
      </div>
    </Block>
  );
}

const SEARCH_FIELDS = commonFields(['from', 'to', 'subject', 'is', 'has', 'in', 'tag', 'before', 'after', 'newer_than', 'larger'], {
  is: {
    choices: [
      { value: 'unread', label: 'devkit.unread' },
      { value: 'starred', label: 'devkit.starred' },
    ],
  },
  has: { choices: [{ value: 'attachment', label: 'devkit.hasAttachment' }] },
});

const suggestPeople: ValueSuggester = (_field, prefix) => {
  const needle = prefix.toLowerCase();
  return Promise.resolve(
    PEOPLE.filter((person) => `${person.name ?? ''} ${person.email ?? ''}`.toLowerCase().includes(needle)).map((person) => ({
      value: person.email ?? '',
      label: person.name ?? person.email ?? '',
      ...(person.name && person.email ? { detail: person.email } : {}),
      icon: 'user',
    })),
  );
};

const FOLDERS = ['Inbox', 'Sent', 'Archive'];

function SearchBlock() {
  const [text, setText] = useState('from:ana@staging.test has:attachment -in:trash');
  const [folder, setFolder] = useState('Inbox');
  const [open, setOpen] = useState<number | null>(null);
  const [asideOpen, setAsideOpen] = useState(false);
  const { node, problems } = parseQuery(text, { fields: SEARCH_FIELDS.map((field) => field.name) });
  return (
    <Block title={t('devkit.search')}>
      <QueryInput label={t('devkit.searchMail')} value={text} onValue={setText} fields={SEARCH_FIELDS} suggest={suggestPeople} onSubmit={(query) => toast(query || '∅')} />
      <code class="devkit-code">{problems.length ? `${printQuery(node)}  (${problems.map((problem) => problem.kind).join(', ')})` : printQuery(node)}</code>
      <div class="devkit-row">
        <Button icon="command" onClick={() => openCommandBar()}>
          {t('devkit.commandBar')}
        </Button>
        <Button variant="ghost" icon="panel-left" onClick={() => setAsideOpen(true)}>
          {t('devkit.folders')}
        </Button>
      </div>
      <div class="devkit-panes">
        <Panes
          aside={
            <ul class="menu w-full">
              {FOLDERS.map((name) => (
                <li key={name}>
                  <button
                    type="button"
                    class={name === folder ? 'menu-active' : undefined}
                    onClick={() => {
                      setFolder(name);
                      setAsideOpen(false);
                    }}
                  >
                    {name}
                  </button>
                </li>
              ))}
            </ul>
          }
          asideLabel={t('devkit.folders')}
          asideOpen={asideOpen}
          onAsideClose={() => setAsideOpen(false)}
          list={
            <ul class="menu w-full">
              {[1, 2, 3, 4].map((at) => (
                <li key={at}>
                  <button type="button" class={open === at ? 'menu-active' : undefined} onClick={() => setOpen(at)}>
                    {folder} · {t('devkit.message', { n: at })}
                  </button>
                </li>
              ))}
            </ul>
          }
          detail={
            open === null ? null : (
              <div class="flex flex-col gap-2 p-4">
                <Button variant="ghost" size="sm" icon="arrow-left" class="self-start" onClick={() => setOpen(null)}>
                  {t('devkit.back')}
                </Button>
                <p>{t('devkit.message', { n: open })}</p>
              </div>
            )
          }
          empty={<EmptyState icon="mail" title={t('devkit.nothingOpen')} />}
        />
      </div>
    </Block>
  );
}

function setTheme(theme: string): void {
  document.documentElement.dataset.theme = theme;
}

export default function DevkitScreen(_props: Readonly<RouteProps>) {
  const [theme, setThemeState] = useState(() => document.documentElement.dataset.theme ?? 'light');
  const [simple, setSimple] = useState(() => document.documentElement.hasAttribute('data-simple'));
  return (
    <section class="devkit-screen">
      <header class="devkit-header">
        <Icon name="sparkles" size={22} />
        <h1 class="text-xl font-semibold">{t('devkit.title')}</h1>
        <div class="ml-auto flex flex-wrap items-end gap-3">
          <Select
            label={t('devkit.theme')}
            size="sm"
            value={theme}
            onChange={(value) => {
              setTheme(value);
              setThemeState(value);
            }}
            options={THEMES.map((theme) => ({ value: theme.id, label: theme.id }))}
          />
          <Check
            label={t('devkit.simple')}
            variant="switch"
            size="sm"
            checked={simple}
            onChange={(on) => {
              document.documentElement.toggleAttribute('data-simple', on);
              setSimple(on);
            }}
          />
        </div>
      </header>
      <ButtonsBlock />
      <FeedbackBlock />
      <OverlaysBlock />
      <InputsBlock />
      <CollectionsBlock />
      <IdentityBlock />
      <SearchBlock />
    </section>
  );
}
