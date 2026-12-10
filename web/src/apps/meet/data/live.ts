// Live updates. When a meeting changes (edited, ended, deleted, or someone
// starts it), the server pushes {type: 'collab_update', kind: 'meet', id} on
// the page's chat socket to everyone who can see it. After the socket was
// lost and comes back, anything may have changed.
import { chatSocket } from '@lib/legacy/chat/socket';

/** `listener` gets the id of the meeting that changed, or '*' when everything should be read again. */
export function onMeetChange(listener: (change: string) => void): () => void {
  let lost = false;
  return chatSocket().subscribe((frame) => {
    if (frame.type === 'chat_ws_close') {
      lost = true;
      return;
    }
    if (frame.type === 'chat_ws_open') {
      if (lost) listener('*');
      lost = false;
      return;
    }
    const id = frame['id'];
    if (frame.type === 'collab_update' && frame['kind'] === 'meet' && typeof id === 'string' && id) listener(id);
  });
}
