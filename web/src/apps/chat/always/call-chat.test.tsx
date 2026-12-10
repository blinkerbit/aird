// The conversation inside the call overlay, on any page: the engine hands
// over a host element and the new UI renders the thread there.
import { describe, expect, it, vi } from 'vitest';
import { mountCallChat, releaseCallChat } from './call-chat';

vi.mock('./CallChatView', () => ({ CallChat: ({ convId }: Readonly<{ convId: string }>) => <p>chat with {convId}</p> }));

describe('chat during a call', () => {
  it('renders the conversation into the overlay, moves when the engine asks, and leaves when released', async () => {
    const first = document.createElement('div');
    const second = document.createElement('div');
    document.body.append(first, second);
    expect(await mountCallChat(first, 'c1')).toBe(true);
    expect(first.textContent).toBe('chat with c1');
    expect(await mountCallChat(second, 'c2')).toBe(true);
    expect(first.textContent).toBe('');
    expect(second.textContent).toBe('chat with c2');
    releaseCallChat();
    expect(second.textContent).toBe('');
  });

  it('gives up a mount the engine replaced while the view was loading', async () => {
    const first = document.createElement('div');
    const second = document.createElement('div');
    const late = mountCallChat(first, 'c1');
    const now = mountCallChat(second, 'c2');
    expect(await late).toBe(false);
    expect(await now).toBe(true);
    expect(first.textContent).toBe('');
    releaseCallChat();
  });
});
