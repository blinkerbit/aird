// End-to-end calls in the kept call engine (docs/build-notes/e2ee-built-H.md): a 409
// e2ee_required is asked again only when this device can encrypt the call,
// refusals say why on the call screen, and nobody's unencrypted media plays.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  callSnapshot,
  e2eeNoteText,
  initCalls,
  isE2eeRequired,
  joinStandaloneCall,
  sendsPlain,
  startConversationCall,
} from '/static/js/chat-calls.js';

function required() {
  const err = new Error("This call is end-to-end encrypted, and this device doesn't have its key yet.");
  err.status = 409;
  err.reason = 'e2ee_required';
  return err;
}

function e2eeError(problem) {
  const err = new Error(`call e2ee: ${problem}`);
  err.name = 'CallE2EEError';
  err.problem = problem;
  return err;
}

// The engine loads LiveKit on joining; load it once here, in real time.
beforeAll(async () => {
  await import('/static/js/vendor/livekit-client.bundle.js');
}, 60_000);

async function settle(ms = 0) {
  for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(ms);
}

describe('the pieces', () => {
  it('knows the server’s e2ee refusal from other answers', () => {
    expect(isE2eeRequired(required())).toBe(true);
    expect(isE2eeRequired({ status: 409, reason: 'Call ended' })).toBe(false);
    expect(isE2eeRequired({ status: 403, reason: 'e2ee_required' })).toBe(false);
    expect(isE2eeRequired(null)).toBe(false);
  });

  it('finds anyone sending something unencrypted, only in an encrypted call', () => {
    const pubs = (...flags) => new Map(flags.map((isEncrypted, i) => [`t${i}`, { isEncrypted }]));
    expect(sendsPlain({ identity: 'bo', trackPublications: pubs(true, false) }, true)).toBe(true);
    expect(sendsPlain({ identity: 'bo', trackPublications: pubs(true, true) }, true)).toBe(false);
    expect(sendsPlain({ identity: 'bo', trackPublications: pubs() }, true)).toBe(false);
    // A plain call, or this device: never.
    expect(sendsPlain({ identity: 'bo', trackPublications: pubs(false) }, false)).toBe(false);
    expect(sendsPlain({ identity: 'me', isLocal: true, trackPublications: pubs(false) }, true)).toBe(false);
  });

  it('says who can’t be seen and heard, and why', () => {
    const troubles = new Map([
      ['bo:1', { kind: 'plain' }],
      ['cy:2', { kind: 'decrypt' }],
      ['', { kind: 'local' }],
    ]);
    expect(e2eeNoteText(troubles)).toBe(
      "Not end-to-end encrypted: bo. You can't see or hear them. Can't decrypt cy. Encryption had a problem on this device: the others may not see or hear you.",
    );
    expect(e2eeNoteText(new Map())).toBe('');
  });
});

describe('calling in an end-to-end chat', () => {
  let api;
  let canJoin;
  let open;

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    api = vi.fn();
    canJoin = vi.fn();
    open = vi.fn();
    initCalls({ me: 'test', api, sendWs: () => true, callE2EE: { canJoin, open } });
  });

  afterEach(async () => {
    await settle(10_000);
    vi.useRealTimers();
  });

  it('stops before anyone rings when this device has no key, and says so', async () => {
    api.mockRejectedValueOnce(required());
    canJoin.mockResolvedValue('no_key');
    startConversationCall('c1', 'video');
    await settle();
    expect(api).toHaveBeenCalledTimes(1);
    expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ mode: 'video' });
    expect(canJoin).toHaveBeenCalledWith('chat:c1');
    expect(open).not.toHaveBeenCalled();
    expect(callSnapshot()).toMatchObject({ phase: 'idle', ending: true, status: "This call is end-to-end encrypted, and this device doesn't have its key yet." });
  });

  it('says when the browser can’t encrypt calls', async () => {
    api.mockRejectedValueOnce(required());
    canJoin.mockResolvedValue('unsupported');
    startConversationCall('c1', 'video');
    await settle();
    expect(callSnapshot().status).toMatch(/This browser can't join it/);
  });

  it('asks again saying it encrypts, then opens encryption for the chat’s own space', async () => {
    api.mockRejectedValueOnce(required()).mockResolvedValueOnce({
      url: 'wss://lk.invalid', token: 't', room: 'aird-call-k1', mode: 'video', call_id: 'k1', e2ee: { space: 'chat:other', epoch: 2 },
    });
    canJoin.mockResolvedValue('');
    open.mockRejectedValue(e2eeError('worker'));
    startConversationCall('c1', 'video');
    await settle();
    expect(api).toHaveBeenCalledTimes(2);
    expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ mode: 'video', e2ee: true });
    // The space this page worked out, not the one the server named.
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ room: 'aird-call-k1', space: 'chat:c1', serverEpoch: 2 }));
    expect(callSnapshot().status).toBe("Couldn't start end-to-end encryption for this call. Try again.");
  });

  it('never joins plain a chat this device knows is end-to-end (a downgrade answer)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const expects = vi.fn().mockResolvedValue(true);
    initCalls({ callE2EE: { canJoin, open, expects } });
    api.mockResolvedValueOnce({ url: 'wss://lk.invalid', token: 't', room: 'aird-call-k2', mode: 'video', call_id: 'k2' });
    startConversationCall('c1', 'video');
    await settle();
    expect(expects).toHaveBeenCalledWith('chat:c1');
    expect(open).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    expect(callSnapshot()).toMatchObject({
      phase: 'idle',
      status: "This call should be end-to-end encrypted, but the server didn't set it up. Not joining.",
    });
    warn.mockRestore();
  });

  it('waits for this device’s keys when the call is answered right after the page loads', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The keys start 1 s after the plain answer, then know the chat is end-to-end.
    const expects = vi.fn(() => new Promise((resolve) => { setTimeout(() => resolve(true), 1000); }));
    initCalls({ callE2EE: { canJoin, open, expects } });
    api.mockResolvedValueOnce({ url: 'wss://lk.invalid', token: 't', room: 'aird-call-k3', mode: 'video', call_id: 'k3' });
    startConversationCall('c1', 'video');
    await settle();
    expect(expects).toHaveBeenCalledWith('chat:c1');
    expect(callSnapshot().phase).not.toBe('idle');
    await settle(100);
    expect(open).not.toHaveBeenCalled();
    expect(callSnapshot()).toMatchObject({
      phase: 'idle',
      status: "This call should be end-to-end encrypted, but the server didn't set it up. Not joining.",
    });
    warn.mockRestore();
  });

  it('leaves other refusals as they were', async () => {
    const ended = new Error('Call ended');
    ended.status = 409;
    api.mockRejectedValueOnce(ended);
    startConversationCall('c1', 'video');
    await settle();
    expect(canJoin).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledTimes(1);
    expect(callSnapshot().status).toBe('Call ended');
  });
});

describe('joining an end-to-end meeting', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
  });

  afterEach(async () => {
    await settle(10_000);
    vi.useRealTimers();
  });

  it('shows why on the call screen when its link’s key is out of date', async () => {
    const open = vi.fn().mockRejectedValue(e2eeError('stale_link'));
    initCalls({ me: 'test', api: vi.fn(), callE2EE: { canJoin: vi.fn(), open } });
    const joined = joinStandaloneCall({ url: 'wss://lk.invalid', token: 't', mode: 'video', room: 'aird-meet-m1', e2ee: { space: 'meet:m1', epoch: 5 } }, { title: 'Board' });
    await settle();
    await joined;
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ room: 'aird-meet-m1', space: 'meet:m1', serverEpoch: 5 }));
    expect(callSnapshot()).toMatchObject({ phase: 'idle', status: 'The call key in your link is out of date. Ask for a new link.' });
  });

  it('refuses without the hooks rather than joining plain', async () => {
    initCalls({ me: 'test', api: vi.fn(), callE2EE: undefined });
    const joined = joinStandaloneCall({ url: 'wss://lk.invalid', token: 't', mode: 'video', room: 'aird-meet-m1', e2ee: { space: 'meet:m1' } }, { title: 'Board' });
    await settle();
    await joined;
    expect(callSnapshot()).toMatchObject({ phase: 'idle', status: "This call is end-to-end encrypted, and this device doesn't have its key yet." });
  });
});
