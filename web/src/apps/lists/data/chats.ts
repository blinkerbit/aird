// A list's access through chats, changed from the list's settings: whether a
// group carries it (people who join later get it), and taking a chat's access
// away. Both go through chat's endpoints (docs/chat-list-access-api.md), so
// the engine is asked to announce the list's new state afterwards.
import { getEngine } from '@engine';
import { nudge } from './store';

const refs = (conversationId: string) => `/api/chat/conversations/${encodeURIComponent(conversationId)}/refs`;

function refresh(listId: string): void {
  nudge([listId]).catch(() => undefined);
}

/** Turn "Include people who join later" on or off for a group the list is shared in. */
export async function setChatFollow(conversationId: string, listId: string, follow: boolean): Promise<void> {
  await getEngine().http.patch(`${refs(conversationId)}/list/${encodeURIComponent(listId)}/access`, { follow });
  refresh(listId);
}

/** Take the list off a chat, with the access that chat gave (people invited one by one keep theirs). */
export async function removeChat(conversationId: string, listId: string): Promise<void> {
  await getEngine().http.request(refs(conversationId), { method: 'DELETE', json: { refs: [{ kind: 'list', id: listId }] } });
  refresh(listId);
}
