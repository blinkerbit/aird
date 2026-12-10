// What can be linked into a chat (its shelf), as the server names it
// (aird/plugins/chat/collab_refs_http.py).
import type { EntityKind, EntityRef } from '@contracts/wire.generated';

export const REF_KINDS: Partial<Record<EntityKind, 'meet' | 'poll' | 'list'>> = {
  'meet.room': 'meet',
  'polls.poll': 'poll',
  'lists.list': 'list',
};

export function isShareable(ref: EntityRef): boolean {
  return REF_KINDS[ref.kind] !== undefined;
}
