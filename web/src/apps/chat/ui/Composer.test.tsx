// The composer: Enter to send (and the old switch), marks, replies, edits and
// @people in groups.
import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeRaw } from '@lib/storage';
import { dragGesture } from '@shell';
import { activeId, me } from '../data/store';
import type { Conversation } from '../data/types';
import { Composer, type ComposerTarget } from './Composer';
import { composerFor } from './composer-state';

function target(key: string, group: Conversation | null = null): ComposerTarget & { send: ReturnType<typeof vi.fn>; edit: ReturnType<typeof vi.fn> } {
  return {
    key,
    label: 'Message Ben',
    convId: key,
    group,
    restoreText: false,
    send: vi.fn(() => Promise.resolve()),
    sendGif: vi.fn(() => Promise.resolve()),
    edit: vi.fn(() => Promise.resolve()),
    typing: vi.fn(),
  };
}

function box(): HTMLTextAreaElement {
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message Ben' });
}

function type(text: string): void {
  const el = box();
  el.value = text;
  el.setSelectionRange(text.length, text.length);
  fireEvent.input(el);
}

describe('Composer', () => {
  afterEach(() => {
    writeRaw('aird-chat-enter-to-send', null, 'local');
  });

  it('sends on Enter as the old HTML subset, Shift+Enter adds a line', () => {
    const t1 = target('k1');
    render(<Composer target={t1} />);
    type('hi **there**');
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    expect(t1.send).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(t1.send).toHaveBeenCalledTimes(1);
    const draft = t1.send.mock.calls[0]?.[0] as { body: string; text: string };
    expect(draft.body).toBe('hi <strong>there</strong>');
    expect(composerFor('k1').text.value).toBe('');
  });

  it("keeps plain text as typed, and honours 'aird-chat-enter-to-send'='0'", () => {
    writeRaw('aird-chat-enter-to-send', '0', 'local');
    const t2 = target('k2');
    render(<Composer target={t2} />);
    type('a < b & c');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(t2.send).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    expect((t2.send.mock.calls[0]?.[0] as { body: string }).body).toBe('a < b & c');
  });

  it('wraps the selection with Ctrl+B', () => {
    render(<Composer target={target('k3')} />);
    type('bold');
    box().setSelectionRange(0, 4);
    fireEvent.keyDown(box(), { key: 'b', ctrlKey: true });
    expect(composerFor('k3').text.value).toBe('**bold**');
  });

  it('shows the reply being written and Escape drops it', () => {
    composerFor('k4').reply.value = { id: 'm1', quote: 'see you' };
    render(<Composer target={target('k4')} />);
    expect(screen.getByText('see you')).toBeTruthy();
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(composerFor('k4').reply.value).toBeNull();
  });

  it('saves an edit through the target', () => {
    const t5 = target('k5');
    composerFor('k5').editing.value = { id: 'm9', original: 'old' };
    composerFor('k5').text.value = 'new *text*';
    render(<Composer target={t5} />);
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(t5.edit).toHaveBeenCalledWith('m9', 'new <em>text</em>');
  });

  it('suggests group members after @ and picks with the keyboard', async () => {
    me.value = 'ana';
    const group = {
      id: 'g1',
      kind: 'group',
      title: 'Team',
      peer_username: '',
      peer_display_name: '',
      members: [
        { username: 'ana', display_name: 'Ana', accepted: 1 },
        { username: 'ben', display_name: 'Ben', accepted: 1 },
        { username: 'bea', display_name: 'Bea', accepted: 1 },
      ],
      request: null,
      muted: false,
      updated_at: '',
      unread: 0,
      last_preview: '',
      last_type: null,
      last_e2e: null,
      avatar_url: '',
    } as unknown as Conversation;
    render(<Composer target={target('k6', group)} />);
    type('hi @be');
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['BBen@ben', 'BBea@bea']);
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(composerFor('k6').text.value).toBe('hi @bea ');
  });

  it('drops a list or a chat into this conversation, not the focused one', () => {
    activeId.value = 'other';
    composerFor('other').text.value = '';
    composerFor('tile').text.value = '';
    render(<Composer target={target('tile')} />);
    const composer = box().closest('.chat-composer');
    expect(composer).toBeTruthy();
    dragGesture.value = { kind: 'section', section: 'lists', tileId: null };
    fireEvent.drop(composer!);
    expect(composerFor('tile').text.value).toBe('');
    dragGesture.value = { kind: 'list', id: '1', slug: 'groceries', title: 'Groceries' };
    fireEvent.drop(composer!);
    expect(composerFor('tile').text.value).toBe('#list:groceries ');
    expect(composerFor('other').text.value).toBe('');
    dragGesture.value = { kind: 'chat', id: 'other', title: 'Ops', quote: 'Ship it' };
    fireEvent.drop(composer!);
    expect(composerFor('tile').text.value).toContain('> Ship it');
    expect(composerFor('tile').text.value).toContain('Ops');
    expect(activeId.value).toBe('other');
    dragGesture.value = null;
    activeId.value = '';
  });
});
