// The conversation inside the call overlay (the engine's "Chat" button): the
// engine hands over a host element and the new UI renders the thread there,
// on every page (the old pages only managed it on /chat).
import { render } from 'preact';

let host: HTMLElement | null = null;

export async function mountCallChat(el: HTMLElement, convId: string): Promise<boolean> {
  if (host && host !== el) render(null, host);
  host = el;
  const { CallChat } = await import('./CallChatView');
  if (host !== el) return false;
  render(<CallChat convId={convId} />, el);
  return true;
}

export function releaseCallChat(): void {
  if (host) render(null, host);
  host = null;
}
