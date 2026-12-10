// Inbox tabs (Primary, Promotions, …): each tab is a saved search kept to the
// Inbox, made from a search or a tag; Primary is the Inbox without what the
// other tabs show (data/list.ts). Tabs are on when mail.inbox_tabs is (the view
// options' Inbox layout), and kept in mail.saved_searches with tab: true.
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { Tabs, panelId, tabId } from '@kit/tabs';
import { IconButton, Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { RadioGroup, Select, TextField } from '@kit/field';
import { toast } from '@kit/toast';
import { getSetting, setSetting, t } from '@shell';
import { inboxTabs, type ListPlan } from '../data/list';
import type { MailTagDef, SavedSearch } from '../settings/defs';
import { go, type MailRoute } from '../state/route';
import { listSettings } from '../state/prefs';

const ID_BASE = 'mail-inbox-tabs';
const PRIMARY = 'primary';
const KEY = 'mail.saved_searches';

/** Tabs show over the Inbox of one account, and over a tab, when they are on (not over search results). */
export function tabsShown(route: MailRoute, plan: ListPlan | null): boolean {
  const settings = listSettings();
  if (!plan || plan.searching || !settings.inboxTabs || settings.inboxSections) return false;
  return !!route.view?.startsWith('tab:') || (!route.view && plan.role === 'inbox' && plan.parts.length === 1);
}

const currentTab = (route: MailRoute): string => (route.view?.startsWith('tab:') ? route.view.slice(4) : PRIMARY);

function savedList(): SavedSearch[] {
  const value = getSetting<unknown>(KEY);
  return Array.isArray(value) ? (value as SavedSearch[]) : [];
}

/** A tag as a search: tag:name, quoted when it has spaces. */
export function tagQuery(name: string): string {
  return /[\s"]/.test(name) ? `tag:"${name.replace(/"/g, '')}"` : `tag:${name}`;
}

function newId(list: readonly SavedSearch[]): string {
  let id = `tab${Date.now().toString(36)}`;
  while (list.some((item) => item.id === id)) id = `${id}x`;
  return id;
}

/** Add a tab, or change one; resolves with its id. */
export async function saveTab(name: string, query: string, id?: string): Promise<string> {
  const list = savedList();
  if (id) {
    await setSetting(
      KEY,
      list.map((item) => (item.id === id ? { ...item, name, query, tab: true } : item)),
    );
    return id;
  }
  const made: SavedSearch = { id: newId(list), name, query, tab: true };
  await setSetting(KEY, [...list, made]);
  return made.id;
}

/** Take a tab away (its saved search goes too); resolves with a function that puts it back. */
export async function removeTab(id: string): Promise<() => Promise<void>> {
  const before = savedList();
  const at = before.findIndex((item) => item.id === id);
  await setSetting(
    KEY,
    before.filter((item) => item.id !== id),
  );
  return async () => {
    const item = before[at];
    const now = savedList();
    if (!item || now.some((one) => one.id === id)) return;
    const next = [...now];
    next.splice(Math.min(at, next.length), 0, item);
    await setSetting(KEY, next);
  };
}

type Kind = 'search' | 'tag';

interface Editing {
  readonly id?: string;
  readonly name: string;
  readonly kind: Kind;
  readonly query: string;
  readonly tag: string;
}

function editingFor(saved: SavedSearch | null, tags: readonly MailTagDef[]): Editing {
  if (!saved) return { name: '', kind: 'search', query: '', tag: tags[0]?.name ?? '' };
  const tag = tags.find((item) => saved.query.trim() === tagQuery(item.name));
  return { id: saved.id, name: saved.name, kind: tag ? 'tag' : 'search', query: tag ? '' : saved.query, tag: tag?.name ?? tags[0]?.name ?? '' };
}

/** Make or change a tab: a name, and either a search or a tag. */
function TabDialog({ start, onClose }: Readonly<{ start: Editing; onClose: (id: string | null) => void }>) {
  const tags = listSettings().tags;
  const [draft, setDraft] = useState(start);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const tagged = draft.tag ? tagQuery(draft.tag) : '';
  const query = draft.kind === 'tag' ? tagged : draft.query.trim();
  const nameError = tried && !draft.name.trim() ? t('mail.tabs.nameNeeded') : null;
  const missing = draft.kind === 'tag' ? t('mail.tabs.tagNeeded') : t('mail.tabs.queryNeeded');
  const queryError = tried && !query ? missing : null;
  const save = async () => {
    setTried(true);
    if (!draft.name.trim() || !query) return;
    setBusy(true);
    try {
      const id = await saveTab(draft.name.trim(), query, draft.id);
      onClose(id);
    } catch {
      toast({ message: t('mail.tabs.saveFailed'), tone: 'error' });
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      size="sm"
      title={t(start.id ? 'mail.tabs.editTitle' : 'mail.tabs.addTitle')}
      onClose={() => onClose(null)}
      initialFocus="#mail-tab-name"
      footer={
        <>
          <Button variant="ghost" onClick={() => onClose(null)}>
            {t('mail.tabs.cancel')}
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {t(start.id ? 'mail.tabs.save' : 'mail.tabs.addTab')}
          </Button>
        </>
      }
    >
      <form
        class="mail-tab-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <TextField id="mail-tab-name" label={t('mail.tabs.name')} value={draft.name} onValue={(name) => setDraft({ ...draft, name })} error={nameError} required />
        <RadioGroup<Kind>
          label={t('mail.tabs.shows')}
          value={draft.kind}
          onChange={(kind) => setDraft({ ...draft, kind })}
          options={[
            { value: 'search', label: t('mail.tabs.bySearch'), description: t('mail.tabs.bySearchHint') },
            { value: 'tag', label: t('mail.tabs.byTag'), description: t('mail.tabs.byTagHint'), disabled: !tags.length },
          ]}
        />
        {draft.kind === 'tag' ? (
          <Select<string> label={t('mail.tabs.tag')} value={draft.tag} onChange={(tag) => setDraft({ ...draft, tag })} options={tags.map((tag) => ({ value: tag.name, label: tag.name }))} error={queryError} />
        ) : (
          <TextField label={t('mail.tabs.query')} hint={t('mail.tabs.queryHint')} value={draft.query} onValue={(text) => setDraft({ ...draft, query: text })} error={queryError} required />
        )}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** The tab bar over the Inbox: Primary and the tabs, a button to add one, and a menu to change them. */
export function InboxTabs({ route, plan }: Readonly<{ route: MailRoute; plan: ListPlan | null }>) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const settings = listSettings();
  if (!tabsShown(route, plan)) return null;
  const tabs = inboxTabs(settings);
  const value = currentTab(route);
  const pick = (id: string) => go(route, { view: id === PRIMARY ? null : `tab:${id}`, email: null, emailAccount: null, reader: null });
  const items = [{ id: PRIMARY, label: t('mail.tabs.primary'), icon: 'inbox' }, ...tabs.map((tab) => ({ id: tab.id, label: tab.name, ...(tab.icon ? { icon: tab.icon } : {}) }))];
  const manage: MenuEntry[] = tabs.flatMap((tab, index): MenuEntry[] => [
    ...(index ? [{ kind: 'separator' } as const] : []),
    { id: `edit-${tab.id}`, label: t('mail.tabs.edit', { name: tab.name }), icon: 'pencil', run: () => setEditing(editingFor(tab, settings.tags)) },
    {
      id: `remove-${tab.id}`,
      label: t('mail.tabs.remove', { name: tab.name }),
      icon: 'trash',
      danger: true,
      run: async () => {
        if (value === tab.id) pick(PRIMARY);
        const undo = await removeTab(tab.id);
        toast({ message: t('mail.tabs.removed', { name: tab.name }), tone: 'success', undo });
      },
    },
  ]);
  return (
    <div class="mail-tabs">
      <Tabs idBase={ID_BASE} items={items} value={tabs.some((tab) => tab.id === value) ? value : PRIMARY} onChange={pick} label={t('mail.tabs.label')} size="sm" class="mail-tabs-list" />
      <IconButton icon="plus" label={t('mail.tabs.add')} size="sm" onClick={() => setEditing(editingFor(null, settings.tags))} />
      {tabs.length ? <MenuButton icon="more-horizontal" label={t('mail.tabs.manage')} entries={manage} /> : null}
      {editing ? (
        <TabDialog
          start={editing}
          onClose={(id) => {
            setEditing(null);
            if (id) pick(id);
          }}
        />
      ) : null}
    </div>
  );
}

/** The list under the tabs, as the selected tab's panel (or just the list when tabs are off). */
export function InboxTabPanel({ route, plan, children }: Readonly<{ route: MailRoute; plan: ListPlan | null; children: ComponentChildren }>) {
  if (!tabsShown(route, plan)) return <>{children}</>;
  const value = currentTab(route);
  return (
    <div class="mail-tab-panel" role="tabpanel" id={panelId(ID_BASE, value)} aria-labelledby={tabId(ID_BASE, value)}>
      {children}
    </div>
  );
}
