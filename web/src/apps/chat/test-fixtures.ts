// Shared test data for chat's unit tests (not part of the app bundle).
import type { Conversation, Member, Message } from './data/types';

export function member(username: string, accepted = 1): Member {
  return { username, display_name: username.charAt(0).toUpperCase() + username.slice(1), accepted };
}

export function conv(id: string, patch: Partial<Conversation> = {}): Conversation {
  return {
    id,
    kind: 'dm',
    title: '',
    peer_username: 'ben',
    peer_display_name: 'Ben',
    members: [member('ana'), member('ben')],
    request: null,
    muted: false,
    updated_at: '2026-12-01T10:00:00Z',
    unread: 0,
    last_preview: '',
    last_type: 'text',
    last_e2e: null,
    avatar_url: '',
    ...patch,
  };
}

export function msg(id: string, convId: string, sender: string, patch: Partial<Message> = {}): Message {
  return {
    id,
    conversation_id: convId,
    sender_username: sender,
    sender_display_name: sender.charAt(0).toUpperCase() + sender.slice(1),
    msg_type: 'text',
    body: `body ${id}`,
    metadata: {},
    reply_to_id: null,
    edited_at: null,
    created_at: `2026-12-01T10:00:${id.replace(/\D/g, '').padStart(2, '0').slice(-2)}Z`,
    reactions: [],
    e2e: false,
    ...patch,
  };
}

/** An encrypted message as the server sends it (the body is '' on the wire). */
export function sealed(id: string, convId: string, sender: string, patch: Partial<Message> = {}): Message {
  return msg(id, convId, sender, { body: '', e2e: true, metadata: { e2e: { v: 1, iv: 'iv', ct: `ct-${id}` } }, ...patch });
}
