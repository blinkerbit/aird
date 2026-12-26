// An incoming ring on a page that never hears how the call ended: signed out,
// socket down or the push lost. It must stop by itself, and stop at once when
// the service worker passes on "answered on another device".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INCOMING_RING_LIMIT_MS, callSnapshot, initCalls } from '/static/js/chat-calls.js';

function ring(callId) {
  globalThis.__AIRD_SHOW_CALL__({ type: 'call_invite', conversation_id: 'c1', call_id: callId, from: 'LSVK', mode: 'video' });
}

describe('an incoming ring nobody settles', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    initCalls({ me: 'test' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the display label separate from the caller identity in the legacy popup and snapshot', async () => {
    globalThis.__AIRD_SHOW_CALL__({ type: 'call_invite', conversation_id: 'c1', call_id: 'named', from: 'ben', from_display_name: 'Ben: Brooks', mode: 'video' });
    expect(callSnapshot().incoming).toMatchObject({ from: 'ben', from_display_name: 'Ben: Brooks' });
    expect(document.querySelector('#chatCallIncomingText').textContent).toContain('Ben: Brooks');
    await vi.advanceTimersByTimeAsync(INCOMING_RING_LIMIT_MS);
    expect(callSnapshot().phase).toBe('idle');
  });

  it('stops by itself a little after the server gives up, and a replay stays quiet', async () => {
    ring('k1');
    expect(callSnapshot().phase).toBe('incoming');
    await vi.advanceTimersByTimeAsync(INCOMING_RING_LIMIT_MS - 1000);
    expect(callSnapshot().phase).toBe('incoming');
    await vi.advanceTimersByTimeAsync(1000);
    expect(callSnapshot().phase).toBe('idle');
    ring('k1');
    expect(callSnapshot().phase).toBe('idle');
  });

  it('stops when the call was answered on another device', async () => {
    ring('k2');
    expect(callSnapshot().phase).toBe('incoming');
    globalThis.dispatchEvent(new CustomEvent('aird-call-invite', { detail: { type: 'call_answered', conversation_id: 'c1', call_id: 'k2' } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callSnapshot().phase).toBe('idle');
  });

  it('a newer ring gets its own time, not what was left of the last one', async () => {
    ring('k3');
    await vi.advanceTimersByTimeAsync(INCOMING_RING_LIMIT_MS - 5000);
    globalThis.dispatchEvent(new CustomEvent('aird-call-invite', { detail: { type: 'call_missed', conversation_id: 'c1', call_id: 'k3' } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callSnapshot().phase).toBe('idle');
    ring('k4');
    await vi.advanceTimersByTimeAsync(10000);
    expect(callSnapshot()).toMatchObject({ phase: 'incoming', callId: 'k4' });
    await vi.advanceTimersByTimeAsync(INCOMING_RING_LIMIT_MS);
    expect(callSnapshot().phase).toBe('idle');
  });
});
