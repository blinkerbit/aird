// The ringing call on any page.
import { act, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toasts } from '@kit/toast';
import type { CallState } from '@lib/legacy/chat/calls';
import { readRaw, writeRaw } from '@lib/storage';
import { conv } from '../test-fixtures';
import { conversations } from '../data/store';
import { IncomingCall } from './IncomingCall';
import { acceptUrl, fallbackRing } from './runtime';

const sent = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    isOpen: () => true,
    send: (frame: Record<string, unknown>) => {
      sent.push(frame);
      return true;
    },
    subscribe: () => () => undefined,
  }),
}));

type Globals = { __AIRD_ACCEPT_CALL__?: (payload: Record<string, unknown>) => void; __AIRD_REJECT_CALL__?: (payload: Record<string, unknown>) => void };
const host = globalThis as Globals;
const invite = { conversation_id: 'c1', call_id: 'k1', from: 'ben', mode: 'video' as const };

function ring(state: Partial<CallState>): void {
  const full: CallState = { phase: 'idle', mode: 'audio', callId: '', conversationId: '', incoming: null, minimized: false, status: '', ending: false, ...state };
  act(() => {
    globalThis.dispatchEvent(new CustomEvent('aird-call-state', { detail: full }));
  });
}

describe('IncomingCall', () => {
  beforeEach(() => {
    conversations.value = [conv('c1')];
    host.__AIRD_ACCEPT_CALL__ = vi.fn();
    host.__AIRD_REJECT_CALL__ = vi.fn();
    writeRaw('aird-silenced-calls', null, 'session');
  });

  afterEach(() => {
    delete host.__AIRD_ACCEPT_CALL__;
    delete host.__AIRD_REJECT_CALL__;
    toasts.value = [];
  });

  it('shows who is calling and answers in the click', () => {
    render(<IncomingCall />);
    expect(screen.queryByRole('dialog')).toBeNull();
    ring({ phase: 'incoming', incoming: invite });
    expect(screen.getByRole('dialog', { name: 'Incoming video call' })).toBeTruthy();
    expect(screen.getByText('Ben')).toBeTruthy();
    expect(screen.getByText('is video calling you')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(host.__AIRD_ACCEPT_CALL__).toHaveBeenCalledWith({ type: 'call_invite', ...invite });
    ring({ phase: 'joining', incoming: null });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows a group caller’s display name from the ring or cached member, retaining the username', () => {
    conversations.value = [conv('c1', {
      kind: 'group',
      title: 'Team',
      members: [{ username: 'ben', display_name: 'Ben Brooks', accepted: 1 }],
    })];
    render(<IncomingCall />);
    ring({ phase: 'incoming', incoming: invite });
    expect(screen.getByText('Ben Brooks · Team')).toBeTruthy();
    const named = { ...invite, from_display_name: 'Ben: Example' };
    ring({ phase: 'incoming', incoming: named });
    expect(screen.getByText('Ben: Example · Team')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(host.__AIRD_ACCEPT_CALL__).toHaveBeenCalledWith({ type: 'call_invite', ...named });
  });

  it('shows the server display name on a cold page and falls back to username', () => {
    conversations.value = [];
    render(<IncomingCall />);
    ring({ phase: 'incoming', incoming: { ...invite, from_display_name: 'Ben: Example' } });
    expect(screen.getByText('Ben: Example')).toBeTruthy();
    ring({ phase: 'incoming', incoming: { ...invite, from_display_name: ' ' } });
    expect(screen.getByText('ben')).toBeTruthy();
  });

  it('declines and keeps this call silent in this tab', () => {
    render(<IncomingCall />);
    ring({ phase: 'incoming', incoming: { ...invite, mode: 'audio' as const } });
    expect(screen.getByRole('dialog', { name: 'Incoming voice call' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(host.__AIRD_REJECT_CALL__).toHaveBeenCalledWith({ type: 'call_invite', ...invite, mode: 'audio' });
    expect(readRaw('aird-silenced-calls', 'session')).toContain('k1');
  });

  it('still rings when the call engine could not load: Decline signals, Accept goes to /chat', () => {
    render(<IncomingCall />);
    act(() => {
      fallbackRing.value = { type: 'call_invite', ...invite, from_display_name: 'Ben: Example' };
    });
    expect(screen.getByRole('dialog', { name: 'Incoming video call' })).toBeTruthy();
    expect(screen.getByText('Ben: Example')).toBeTruthy();
    expect(acceptUrl(fallbackRing.value ?? {})).toBe('/chat?c=c1&call_action=accept&call_id=k1&call_mode=video&call_from=ben');
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(sent).toContainEqual({ type: 'call_decline', conversation_id: 'c1', call_id: 'k1' });
    expect(fallbackRing.value).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it("says so when the call engine isn't there", () => {
    delete host.__AIRD_ACCEPT_CALL__;
    render(<IncomingCall />);
    ring({ phase: 'incoming', incoming: invite });
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(toasts.value.map((x) => x.message)).toEqual(["Calls aren't ready on this page yet. Try again in a moment."]);
  });
});
