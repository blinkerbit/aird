// Chat's data as the server sends it (aird/plugins/chat): the same JSON the old
// page and the Android app read. Field names stay snake_case, as on the wire.

export type ConversationKind = 'dm' | 'group';

export interface Member {
  readonly username: string;
  readonly display_name?: string;
  readonly user_id?: number;
  /** 0 while invited (a request not yet accepted). */
  readonly accepted?: number;
  readonly joined_at?: string;
  readonly online?: boolean;
}

export interface Conversation {
  readonly id: string;
  readonly kind: ConversationKind;
  readonly title: string;
  readonly peer_username: string;
  readonly peer_display_name: string;
  readonly members: readonly Member[];
  /** A chat request: 'incoming' waits for me, 'outgoing' for them. */
  readonly request: 'incoming' | 'outgoing' | null;
  readonly muted: boolean;
  readonly updated_at: string;
  readonly unread: number;
  readonly last_preview: string;
  readonly last_type: string | null;
  /** The last message's encrypted body, for a preview decrypted here. */
  readonly last_e2e: unknown;
  readonly avatar_url: string;
  /** 'e2e' when the conversation is end to end (its space chat:<id>, docs/build-notes/e2ee-built-D.md). */
  readonly e2ee?: 'e2e';
  /** The signed-in person (Android reads it). */
  readonly _me?: string;
  readonly online?: boolean;
  readonly online_count?: number;
}

export interface Reaction {
  readonly emoji: string;
  readonly username: string;
  readonly display_name?: string;
}

export interface ForwardedFrom {
  readonly username: string;
  readonly source_message_id?: string;
  readonly source_conversation_id?: string;
}


export interface Attachment {
  readonly original_name?: string;
  readonly owner_username?: string;
  readonly owner_rel?: string;
  readonly size_bytes?: number;
  /** 'image' | 'gif' | 'voice' | 'folder' | 'video' | 'file' (or newer kinds). */
  readonly media_kind?: string;
  readonly saved_rel?: string;
  readonly share_id?: string;
  readonly share_url?: string;
}

export interface KlipyMeta {
  readonly url: string;
  readonly preview?: string;
  readonly page?: string;
  readonly id?: string;
  readonly title?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface CardMeta {
  readonly kind: string;
  readonly id: string;
  readonly title?: string;
  readonly snapshot?: Readonly<Record<string, unknown>>;
}

export interface MessageMeta {
  readonly e2e?: unknown;
  readonly attachments?: readonly Attachment[];
  readonly owner_rel?: string;
  readonly klipy?: KlipyMeta;
  readonly card?: CardMeta;
  readonly call_id?: string;
  readonly mode?: string;
  readonly from?: string;
  readonly [key: string]: unknown;
}


export interface Message {
  readonly id: string;
  readonly conversation_id: string;
  readonly sender_username: string;
  readonly sender_display_name?: string;
  readonly sender_id?: number;
  /** 'text' | 'file' | 'gif' | 'card' | 'missed' | 'call', or newer types. */
  readonly msg_type: string;
  /** Sanitised HTML (strong, em, b, i, a, code, br); '' when encrypted. */
  readonly body: string;
  readonly metadata: MessageMeta;
  readonly attachment_path?: string | null;
  readonly reply_to_id: string | null;
  readonly edited_at: string | null;
  readonly created_at: string;
  readonly reactions: readonly Reaction[];
  readonly mentions?: readonly string[];
  readonly forwarded_from?: ForwardedFrom | null;
  readonly e2e: boolean;
  readonly file_url?: string;
}

export interface Pin {
  readonly message_id: string;
  readonly pinned_by?: string;
  readonly pinned_at?: string;
  readonly preview?: string;
  readonly sender_username?: string;
}

export interface Receipt {
  readonly username: string;
  readonly last_read_id: string;
  readonly last_read_at?: string | null;
  readonly last_delivered_id?: string;
  readonly last_delivered_at?: string | null;
  readonly decrypted?: boolean | string | null;
}

export interface MessagesPage {
  readonly messages: readonly Message[];
  readonly pins?: readonly Pin[];
  readonly receipts?: readonly Receipt[];
}

export interface UnreadSummary {
  readonly total: number;
  readonly conversations: readonly { readonly id: string; readonly count: number }[];
}

export interface KlipyItem {
  readonly id: string;
  readonly title?: string;
  readonly preview?: string;
  readonly url: string;
  readonly width?: number;
  readonly height?: number;
  readonly page?: string;
}

export interface UserHit {
  readonly username: string;
  readonly display_name?: string;
}

export interface SearchResult extends Message {
  readonly snippet?: string;
}

/**
 * Who can open a list or poll linked to a chat, as the chat sees it
 * (docs/chat-list-access-api.md): the chat's people when it was shared, the
 * group as it is now, particular people (not through this chat), or anyone
 * signed in with the link.
 */
export type RefAccess = 'chat' | 'chat-live' | 'people' | 'public';

export interface ChatRef {
  readonly kind: string;
  readonly id: string;
  readonly title?: string;
  readonly active?: boolean;
  readonly slug?: string;
  /** The old sign ('#groceries' for a list): what old apps insert. */
  readonly token?: string;
  /** The reference ('$$groceries', '%%lunch', '//standup'). */
  readonly ref_token?: string;
  readonly visibility?: string;
  readonly live?: boolean;
  readonly may_share?: boolean;
  /** Lists and polls only (not meetings). */
  readonly access?: RefAccess;
  /** The group carries the access (true only with access 'chat-live'). */
  readonly follow?: boolean;
  /** The conversation is a group: the follow switch applies only there. */
  readonly group?: boolean;
  /** The viewer may change follow, or make a public item chat-only. */
  readonly canChange?: boolean;
  /** Accepted people in this conversation. */
  readonly members?: number;
  /** A list's or poll's counts now ({done, total}, {total_votes, options}): cards show them over their posted snapshot. */
  readonly counts?: Readonly<Record<string, number | boolean>>;
}

/**
 * A list line's card as the reader sees it now (the Planner; the refs' `lines`). A line card
 * links nothing: everyone in the chat sees whether it is done; only people who may change the
 * line may tick it (`canChange`). People who may open an end-to-end list get its sealed words
 * (`text`, in the space `list:<listId>`) to open on their device.
 */
export interface ChatLineState {
  readonly id: string;
  readonly done?: boolean;
  /** Still a task (a checkbox line). */
  readonly task?: boolean;
  readonly canChange?: boolean;
  /** The reader may open the line's list (false: the card hides Open). */
  readonly canOpen?: boolean;
  /** The line was deleted. */
  readonly gone?: boolean;
  readonly listId?: string;
  readonly text?: string;
}

/** An email, event or file pinned to the shelf (by its reference name), as the viewer sees it. */
export interface ChatPin {
  readonly kind: 'mail' | 'event' | 'file';
  /** The reference name (also the id to unpin with). */
  readonly id: string;
  readonly name: string;
  readonly ref_token: string;
  readonly title: string;
  readonly state: 'ok' | 'gone' | 'hidden';
  readonly canOpen: boolean;
  readonly owner?: string;
  readonly mine?: boolean;
  readonly url?: string;
  readonly shareId?: string;
  readonly pinned_by?: string;
}

/** GET or PATCH …/refs/<kind>/<id>/access. */
export interface RefAccessState {
  readonly kind: string;
  readonly id: string;
  readonly access: RefAccess;
  readonly follow: boolean;
  readonly group: boolean;
  readonly canChange: boolean;
  /** Accepted people in the conversation. */
  readonly members: number;
}

export interface RefAccessChange {
  readonly follow?: boolean;
  readonly chatOnly?: true;
}
