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

export function listSettings(): ListSettings {
  return {
    conversations: getSetting<boolean>('mail.conversations'),
    sort: getSetting<SortChoice>('mail.sort'),
    sortLevels: getSetting<readonly SortLevel[]>('mail.sort_levels') ?? [],
    sortEverywhere: getSetting<boolean>('mail.sort_everywhere'),
    unreadFirst: getSetting<boolean>('mail.unread_first'),
    pinnedOnTop: getSetting<boolean>('mail.pinned_on_top'),
    savedSearches: getSetting<readonly SavedSearch[]>('mail.saved_searches') ?? [],
    tags: getSetting<readonly MailTagDef[]>('mail.tags') ?? [],
  };
}

export interface LookPrefs {
  readonly density: Density;
  readonly shape: RowShape;
  readonly preview: boolean;
  readonly tagTint: boolean;
  readonly hoverActions: readonly ListAction[];
  readonly swipeStart: ListAction;
  readonly swipeEnd: ListAction;
  readonly groupByDate: boolean;
  readonly panes: PaneLayout;
}

export function lookPrefs(): LookPrefs {
  return {
    density: getSetting<Density>('mail.density'),
    shape: getSetting<RowShape>('mail.row_shape'),
    preview: getSetting<boolean>('mail.preview_text'),
    tagTint: getSetting<boolean>('mail.tag_tint'),
    hoverActions: getSetting<readonly ListAction[]>('mail.hover_actions') ?? [],
    swipeStart: getSetting<ListAction>('mail.swipe_start'),
    swipeEnd: getSetting<ListAction>('mail.swipe_end'),
    groupByDate: getSetting<boolean>('mail.group_by_date'),
    panes: getSetting<PaneLayout>('mail.panes'),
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
    markRead: getSetting<MarkRead>('mail.mark_read'),
    after: getSetting<AfterAction>('mail.after_action'),
    deleteMode: getSetting<DeleteMode>('mail.delete_mode'),
    archiveMode: getSetting<ArchiveMode>('mail.archive_mode'),
    remoteImages: getSetting<RemoteImages>('mail.remote_images'),
    undoSendS: getSetting<number>('mail.undo_send') ?? 10,
  };
}

const isColor = (value: string): value is TagColor => (TAG_COLORS as readonly string[]).includes(value);

/** Tags as the kit shows them, by keyword. */
export function tagRefs(): ReadonlyMap<string, TagRef> {
  const defs = getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
  return new Map(
    defs.map((def) => [def.keyword, { id: def.keyword, name: def.name, color: isColor(def.color) ? def.color : colorFor(def.keyword), jmapKeyword: def.keyword }]),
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
