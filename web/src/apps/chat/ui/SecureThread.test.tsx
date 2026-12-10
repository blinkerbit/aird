// A Secure Chat room on screen: request, live room, send, end, gone.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '@kit/dialog';
import { toasts } from '@kit/toast';
import type { SecureMessage, SecureRoom, SecureSnapshot } from '@lib/legacy/chat/secret';
import { navigate } from '@shell';
import { composerFor } from './composer-state';
import { bootSecure, secureRooms } from './secure-state';
import { SecureThread } from './SecureThread';

const fake = vi.hoisted(() => {
  const snapshot: { value: SecureSnapshot } = { value: { viewing: null, rooms: [] } };
  const engine = {
    accept: vi.fn(() => Promise.resolve()),
    decline: vi.fn(),
    end: vi.fn(),
    show: vi.fn(),
    closeView: vi.fn(),
    sendMessage: vi.fn(() => Promise.resolve()),
    sendGif: vi.fn(() => Promise.resolve()),
    edit: vi.fn(() => Promise.resolve()),
    remove: vi.fn(),
    react: vi.fn(),
    onAction: vi.fn(),
    resumeBundle: vi.fn(),
  };
  return { snapshot, engine };
});

vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), navigate: vi.fn() }));
vi.mock('@lib/legacy/chat/secret', () => ({
  hasSecureRooms: () => true,
  loadSecure: () => Promise.resolve(fake.engine),
  onSecure: () => () => undefined,
  secureEngine: () => fake.engine,
  secureSnapshot: () => fake.snapshot.value,
  setSecureFailHandler: () => undefined,
  sendSecureTyping: vi.fn(),
}));

function message(id: string, patch: Partial<SecureMessage> = {}): SecureMessage {
  return { id, mine: false, text: `text ${id}`, gif: null, at: Date.UTC(2026, 11, 10, 9, 0), status: 'sent', stuck: false, stuckAt: 0, replyId: '', quote: '', edited: false, reactions: [], attachments: [], ...patch };
}

function room(patch: Partial<SecureRoom> = {}): SecureRoom {
  return { roomId: 'r1', peer: 'dan', open: true, requested: false, unread: 0, rtcLink: false, messages: [], ...patch };
}

async function show(r: SecureRoom | null): Promise<void> {
  fake.snapshot.value = { viewing: r?.roomId ?? null, rooms: r ? [r] : [] };
  await bootSecure();
  secureRooms.value = fake.snapshot.value.rooms;
  render(
    <>
      <SecureThread roomId="r1" />
      <DialogHost />
    </>,
  );
}

describe('SecureThread', () => {
  beforeEach(() => {
    toasts.value = [];
  });

  afterEach(() => {
    secureRooms.value = [];
  });

  it('asks before joining a requested room', async () => {
    await show(room({ open: false, requested: true }));
    const banner = screen.getByRole('region', { name: 'Secure Chat request' });
    expect(within(banner).getByText('dan requested an Enhanced Secure Chat')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(within(banner).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(fake.engine.accept).toHaveBeenCalledWith('r1'));
    expect(navigate).toHaveBeenCalledWith('/chat?secure=r1');
  });

  it('shows the live room, its messages and my message state', async () => {
    await show(room({ rtcLink: true, messages: [message('a1', { text: 'hello' }), message('a2', { mine: true, text: 'hi dan', status: 'seen' })] }));
    await waitFor(() => expect(fake.engine.show).toHaveBeenCalledWith('r1'));
    expect(screen.getByText('hello')).toBeTruthy();
    expect(screen.getByText('Seen')).toBeTruthy();
    expect(screen.getByText(/Direct peer link active/)).toBeTruthy();
    expect(screen.getByText('Enhanced Secure Chat · live while you are both here')).toBeTruthy();
  });

  it('sends through the engine with the reply, and refuses files from my Aird', async () => {
    await show(room());
    composerFor('secure:r1').reply.value = { id: 'a1', quote: 'hello' };
    const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message dan securely' });
    box.value = 'secret *plan*';
    fireEvent.input(box);
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(fake.engine.sendMessage).toHaveBeenCalledWith({ text: 'secret <em>plan</em>', files: [], reply: { id: 'a1', quote: 'hello' } }));
    composerFor('secure:r1').paths.value = [{ path: 'docs/a.pdf', isDir: false }];
    box.value = 'with a path';
    fireEvent.input(box);
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(toasts.value.map((x) => x.message)).toContain("Files from your Aird can't be sent in Enhanced Secure Chat. Upload or paste the file instead."));
    expect(fake.engine.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('retries a stuck message and ends the room after asking', async () => {
    await show(room({ messages: [message('a3', { mine: true, stuck: true, status: 'sending' })] }));
    expect(screen.getByText('Still sending')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(fake.engine.onAction).toHaveBeenCalledWith('resend', 'a3');
    fireEvent.click(screen.getByRole('button', { name: 'End' }));
    const dialog = await screen.findByRole('dialog', { name: 'End this Secure Chat?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'End' }));
    await waitFor(() => expect(fake.engine.end).toHaveBeenCalledWith('r1'));
    expect(navigate).toHaveBeenCalledWith('/chat');
  });

  it('says when the room has ended', async () => {
    await show(null);
    expect(screen.getByText('This Secure Chat has ended')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to conversations' }));
    expect(navigate).toHaveBeenCalledWith('/chat');
  });
});
