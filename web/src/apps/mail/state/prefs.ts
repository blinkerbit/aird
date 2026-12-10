// Mail's settings as the screens read them. getSetting reads signals, so a
// component calling these re-renders when a setting changes (here or on
// another device).
import { getSetting, setSetting } from '@shell';
import type { TagRef, TagColor } from '@contracts/wire.generated';
import { colorFor, TAG_COLORS } from '@kit/tokens';
import type { ListSettings } from '../data/list';
import type {
  AfterAction,
  ArchiveMode,
  DeleteMode,
  Density,
  HoverStyle,
  ListAction,
  MailTagDef,
  MarkRead,
  PaneLayout,
  RemoteImages,
  RowShape,
  SavedSearch,
  SortChoice,
  SortLevel,
} from '../settings/defs';
import { MAIL_SETTINGS } from '../settings/defs';
import { hexTone } from '../sidebar/tags';

const DEFAULTS: ReadonlyMap<string, unknown> = new Map(MAIL_SETTINGS.map((def) => [def.key, def.default]));

/** A Mail setting, or its declared default before the shell has registered Mail's settings. */
function setting<T>(key: string): T {
  const value = getSetting<T | undefined>(key);
  return value === undefined ? (DEFAULTS.get(key) as T) : value;
}

export function listSettings(): ListSettings {
  return {
    conversations: setting<boolean>('mail.conversations'),
    sort: setting<SortChoice>('mail.sort'),
    sortLevels: setting<readonly SortLevel[]>('mail.sort_levels') ?? [],
    sortEverywhere: setting<boolean>('mail.sort_everywhere'),
    unreadFirst: setting<boolean>('mail.unread_first'),
    pinnedOnTop: setting<boolean>('mail.pinned_on_top'),
    savedSearches: setting<readonly SavedSearch[]>('mail.saved_searches') ?? [],
    tags: setting<readonly MailTagDef[]>('mail.tags') ?? [],
    inboxSections: setting<boolean>('mail.inbox_sections') === true,
    inboxTabs: setting<boolean>('mail.inbox_tabs') === true,
  };
}

/** The Inbox as one list, in sections by kind of mail, or in tabs. */
export type InboxLayout = 'plain' | 'sections' | 'tabs';

export function inboxLayout(settings: Pick<ListSettings, 'inboxSections' | 'inboxTabs'> = listSettings()): InboxLayout {
  if (settings.inboxSections) return 'sections';
  return settings.inboxTabs ? 'tabs' : 'plain';
}

export function setInboxLayout(layout: InboxLayout): void {
  void setSetting('mail.inbox_sections', layout === 'sections');
  void setSetting('mail.inbox_tabs', layout === 'tabs');
}

export interface LookPrefs {
  readonly density: Density;
  readonly shape: RowShape;
  readonly preview: boolean;
  readonly tagTint: boolean;
  readonly hoverActions: readonly ListAction[];
  readonly hoverStyle: HoverStyle;
  readonly swipeStart: ListAction;
  readonly swipeEnd: ListAction;
  readonly groupByDate: boolean;
  readonly panes: PaneLayout;
}

export function lookPrefs(): LookPrefs {
  return {
    density: setting<Density>('mail.density'),
    shape: setting<RowShape>('mail.row_shape'),
    preview: setting<boolean>('mail.preview_text'),
    tagTint: setting<boolean>('mail.tag_tint'),
    hoverActions: setting<readonly ListAction[]>('mail.hover_actions') ?? [],
    hoverStyle: setting<HoverStyle>('mail.hover_style') === 'floating' ? 'floating' : 'inline',
    swipeStart: setting<ListAction>('mail.swipe_start'),
    swipeEnd: setting<ListAction>('mail.swipe_end'),
    groupByDate: setting<boolean>('mail.group_by_date'),
    panes: setting<PaneLayout>('mail.panes'),
  };
}

export interface ActPrefs {
  readonly markRead: MarkRead;
  readonly after: AfterAction;
  readonly deleteMode: DeleteMode;
  readonly archiveMode: ArchiveMode;
  readonly remoteImages: RemoteImages;
  readonly undoSendS: number;
}

export function actPrefs(): ActPrefs {
  return {
    markRead: setting<MarkRead>('mail.mark_read'),
    after: setting<AfterAction>('mail.after_action'),
    deleteMode: setting<DeleteMode>('mail.delete_mode'),
    archiveMode: setting<ArchiveMode>('mail.archive_mode'),
    remoteImages: setting<RemoteImages>('mail.remote_images'),
    undoSendS: setting<number>('mail.undo_send') ?? 10,
  };
}

const isColor = (value: string): value is TagColor => (TAG_COLORS as readonly string[]).includes(value);

/** Tags as the kit shows them, by keyword. */
export function tagRefs(): ReadonlyMap<string, TagRef> {
  const defs = getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
  return new Map(
    defs.map((def) => [def.keyword, { id: def.keyword, name: def.name, color: isColor(def.color) ? def.color : (hexTone(def.color) ?? colorFor(def.keyword)), jmapKeyword: def.keyword }]),
  );
}

/** Folded groups and expanded conversations stay per device. */
export function foldedGroups(): ReadonlySet<string> {
  return new Set(getSetting<readonly string[]>('mail.folded_groups') ?? []);
}

export function setFolded(key: string, folded: boolean): void {
  const next = new Set(foldedGroups());
  if (folded) next.add(key);
  else next.delete(key);
  void setSetting('mail.folded_groups', [...next]);
}
