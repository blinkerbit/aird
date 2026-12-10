// Mail's settings: keys, defaults and where they live ('account' follows the
// person to every device through /api/settings; 'device' stays in this
// browser). The manifest lists them, so keep this file free of imports.
import type { SettingDef } from '@contracts/section';

export type Density = 'xcompact' | 'compact' | 'regular' | 'nopics' | 'comfortable';
export type RowShape = 'stacked' | 'oneline' | 'columns';
export type PaneLayout = 'split' | 'list' | 'bottom';
export type HoverStyle = 'inline' | 'floating';
export type SortChoice = 'newest' | 'oldest' | 'unread' | 'starred' | 'sender' | 'subject' | 'size' | 'custom';
export type MarkRead = 'instant' | 'delay3' | 'delay5' | 'never';
export type DeleteMode = 'trash' | 'trashRead' | 'permanent';
export type ArchiveMode = 'single' | 'year' | 'month';
export type AfterAction = 'next' | 'previous' | 'list';
export type RemoteImages = 'ask' | 'block' | 'allow';
export type ReceiptReply = 'ask' | 'always' | 'never';
export type ListAction = 'archive' | 'delete' | 'read' | 'star' | 'spam' | 'tag' | 'pin' | 'snooze' | 'move' | 'none';

export interface SortLevel {
  readonly property: 'receivedAt' | 'sentAt' | 'from' | 'to' | 'subject' | 'size' | 'hasKeyword';
  readonly keyword?: string;
  readonly isAscending: boolean;
}

export interface SavedSearch {
  readonly id: string;
  readonly name: string;
  readonly query: string;
  /** Shown as an inbox tab (Primary, Promotions, …). */
  readonly tab?: boolean;
  readonly icon?: string;
  /** Where it looks: 'everything' includes Junk and Trash; absent, all mail but those. */
  readonly scope?: 'mail' | 'everything';
}

export interface MailTagDef {
  /** The JMAP keyword on mail. */
  readonly keyword: string;
  readonly name: string;
  readonly color: string;
  /** Sidebar: always, only with unread mail, or never. */
  readonly show?: 'show' | 'unread' | 'hide';
  readonly order?: number;
}

export interface Template {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly subject: string;
  readonly html: string;
  readonly to?: string;
  readonly cc?: string;
  readonly identityId?: string;
  readonly favourite?: boolean;
  readonly scope?: 'personal' | 'team' | 'company';
  readonly usedAt?: number;
}

export const MAIL_SETTINGS: readonly SettingDef[] = [
  // The list
  { key: 'mail.conversations', default: true, scope: 'account' },
  { key: 'mail.sort', default: 'newest', scope: 'account' },
  { key: 'mail.sort_levels', default: [], scope: 'account' },
  { key: 'mail.sort_everywhere', default: false, scope: 'account' },
  { key: 'mail.group_by_date', default: true, scope: 'account' },
  { key: 'mail.folded_groups', default: [], scope: 'device' },
  { key: 'mail.unread_first', default: false, scope: 'account' },
  { key: 'mail.pinned_on_top', default: true, scope: 'account' },
  { key: 'mail.density', default: 'regular', scope: 'device' },
  { key: 'mail.row_shape', default: 'stacked', scope: 'device' },
  { key: 'mail.preview_text', default: true, scope: 'account' },
  { key: 'mail.tag_tint', default: false, scope: 'account' },
  { key: 'mail.hover_actions', default: ['archive', 'delete', 'read', 'snooze'], scope: 'account' },
  { key: 'mail.hover_style', default: 'inline', scope: 'account' },
  { key: 'mail.swipe_start', default: 'archive', scope: 'account' },
  { key: 'mail.swipe_end', default: 'delete', scope: 'account' },
  { key: 'mail.inbox_sections', default: false, scope: 'account' },
  { key: 'mail.inbox_tabs', default: false, scope: 'account' },
  { key: 'mail.saved_searches', default: [], scope: 'account' },
  { key: 'mail.favourites', default: [], scope: 'account' },
  { key: 'mail.recent_folders', default: [], scope: 'device' },
  { key: 'mail.recent_searches', default: [], scope: 'device' },
  { key: 'mail.tags', default: [], scope: 'account' },
  { key: 'mail.sidebar', default: { hidden: [], order: [], compact: false, collapsed: [] }, scope: 'account' },
  { key: 'mail.combined', default: ['inboxes', 'sent', 'drafts', 'trash', 'archive', 'junk'], scope: 'account' },
  // Reading
  { key: 'mail.panes', default: 'split', scope: 'device' },
  { key: 'mail.mark_read', default: 'instant', scope: 'account' },
  { key: 'mail.mark_read_on_reply', default: true, scope: 'account' },
  { key: 'mail.after_action', default: 'next', scope: 'account' },
  { key: 'mail.delete_mode', default: 'trash', scope: 'account' },
  { key: 'mail.archive_mode', default: 'single', scope: 'account' },
  { key: 'mail.snooze_unread', default: true, scope: 'account' },
  { key: 'mail.remote_images', default: 'ask', scope: 'account' },
  { key: 'mail.trusted_senders', default: [], scope: 'account' },
  { key: 'mail.reader_dark', default: true, scope: 'device' },
  { key: 'mail.reader_text_size', default: 100, scope: 'device' },
  { key: 'mail.reader_my_font', default: false, scope: 'device' },
  { key: 'mail.reader_width', default: 'fit', scope: 'device' },
  { key: 'mail.plain_view', default: false, scope: 'device' },
  { key: 'mail.mono_plain', default: false, scope: 'device' },
  { key: 'mail.toolbar_labels', default: false, scope: 'device' },
  // The reader's look, aids and tools (reader/**)
  { key: 'mail.toolbar_position', default: 'top', scope: 'device' },
  { key: 'mail.reply_docked', default: true, scope: 'device' },
  { key: 'mail.quick_reply', default: true, scope: 'account' },
  { key: 'mail.reader_column', default: 'full', scope: 'device' },
  { key: 'mail.reader_my_colours', default: false, scope: 'device' },
  { key: 'mail.reader_still_images', default: false, scope: 'device' },
  { key: 'mail.reading_mask', default: false, scope: 'device' },
  { key: 'mail.read_voice', default: '', scope: 'device' },
  { key: 'mail.read_rate', default: 1, scope: 'device' },
  { key: 'mail.receipts', default: 'ask', scope: 'account' },
  { key: 'mail.link_check', default: true, scope: 'account' },
  // Writing
  { key: 'mail.undo_send', default: 10, scope: 'account' },
  { key: 'mail.compose_format', default: 'html', scope: 'account' },
  { key: 'mail.compose_font', default: 'sans', scope: 'account' },
  { key: 'mail.compose_size', default: 'normal', scope: 'account' },
  { key: 'mail.compose_direction', default: 'auto', scope: 'account' },
  { key: 'mail.compose_language', default: '', scope: 'account' },
  { key: 'mail.confirm_send', default: false, scope: 'account' },
  { key: 'mail.confirm_external', default: false, scope: 'account' },
  { key: 'mail.check_attachments', default: true, scope: 'account' },
  { key: 'mail.signature_placement', default: 'below', scope: 'account' },
  { key: 'mail.signature_delimiter', default: true, scope: 'account' },
  { key: 'mail.signature_auto', default: true, scope: 'account' },
  { key: 'mail.company_signature', default: null, scope: 'account' },
  { key: 'mail.ask_receipt', default: false, scope: 'account' },
  { key: 'mail.archive_on_reply', default: false, scope: 'account' },
  { key: 'mail.templates', default: [], scope: 'account' },
  { key: 'mail.recent_recipients', default: [], scope: 'account' },
  { key: 'mail.compose_window', default: 'docked', scope: 'device' },
  /** Identities kept for replies only (not offered for new mail): account id → identity ids. */
  { key: 'mail.reply_only', default: {}, scope: 'account' },
  /** +tags sent from before, offered again in From. */
  { key: 'mail.plus_tags', default: [], scope: 'account' },
  { key: 'mail.large_file_limit', default: 20, scope: 'account' },
  /** Shared mailboxes: account id → 'as' (send as the mailbox) or 'behalf' (on behalf of it). */
  { key: 'mail.send_mode', default: {}, scope: 'account' },
  /** Out of office beyond the server's reply: account id → AwayPlan (settings/away-state.ts). */
  { key: 'mail.away', default: {}, scope: 'account' },
  // Notices (read by the server too: MailNotifySettings in the wire schema)
  { key: 'mail.notifications', default: {}, scope: 'account' },
];
