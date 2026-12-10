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

export interface ChatRef {
  readonly kind: string;
  readonly id: string;
  readonly title?: string;
  readonly active?: boolean;
  readonly slug?: string;
  readonly token?: string;
  readonly visibility?: string;
  readonly live?: boolean;
  readonly may_share?: boolean;
}
