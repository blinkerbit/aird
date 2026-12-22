// Joining: the session from the server goes to the call engine with the
// smallest context, request bodies are encoded once, and every refusal has a
// name the screen can explain.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import type * as SealedModule from './sealed';
import { EngineError } from '@engine';
import type { CallState } from '@lib/legacy/chat/calls';
import { callsLoaded, callState, joinMeeting } from '@lib/legacy/chat/calls';
import { b64u } from '@lib/e2ee/crypto/bytes';
import { callE2EEHooks } from '@lib/calls/hooks';
import { forgetGuestKeys, guestKeyFor } from '@lib/calls/e2ee';
import { FakeServer } from '../test-server';
import { callsContext, canRetry, isE2EERequired, JoinError, joinMeet, joinProblem, meetRoom } from './join';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
vi.mock('@lib/legacy/chat/calls', () => ({ joinMeeting: vi.fn(), callsLoaded: vi.fn(), callState: vi.fn() }));
vi.mock('@lib/calls/hooks', () => ({ callE2EEHooks: { canJoin: vi.fn(), open: vi.fn(), expects: vi.fn() } }));
const flag = vi.hoisted(() => ({ on: false }));
vi.mock('./sealed', async (importOriginal) => ({ ...(await importOriginal<typeof SealedModule>()), e2eeFlag: () => flag.on }));

const IDLE: CallState = { phase: 'idle', mode: 'audio', callId: '', conversationId: '', incoming: null, minimized: false, status: '', ending: false };

interface FakeSocket {
  send: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
}
const pageGlobals = globalThis as { AirdChatWS?: FakeSocket };

let server: FakeServer;

beforeEach(() => {
  server = new FakeServer();
  engine.http = server.http;
  vi.mocked(joinMeeting).mockResolvedValue(undefined);
  vi.mocked(callsLoaded).mockReturnValue(false);
  vi.mocked(callState).mockReturnValue(IDLE);
});

afterEach(() => {
  delete pageGlobals.AirdChatWS;
  flag.on = false;
  forgetGuestKeys();
  history.replaceState(null, '', '/');
});

const refused = (status: number, message: string) => new EngineError({ code: status === 503 ? 'unavailable' : 'bad_request', status, message });

describe('why joining failed', () => {
  it('names each refusal from the token endpoint', () => {
    expect(joinProblem(refused(503, 'LiveKit not configured'))).toBe('not-set-up');
    expect(joinProblem(refused(503, 'Database unavailable'))).toBe('unavailable');
    expect(joinProblem(new EngineError({ code: 'forbidden', status: 403, message: 'Forbidden' }))).toBe('forbidden');
    expect(joinProblem(refused(410, 'Meeting expired or ended'))).toBe('ended');
    expect(joinProblem(refused(410, 'Not found'))).toBe('gone');
    expect(joinProblem(refused(410, 'Write access required to join'))).toBe('view-only');
    expect(joinProblem(new EngineError({ code: 'not_found', status: 404, message: 'Meet disabled' }))).toBe('unavailable');
    expect(joinProblem(new EngineError({ code: 'offline', message: 'No connection.' }))).toBe('offline');
    expect(joinProblem(new JoinError('busy'))).toBe('busy');
    expect(joinProblem(new Error('LiveKit could not connect'))).toBe('other');
  });

  it('offers Try again only where it can help', () => {
    expect(canRetry('offline')).toBe(true);
    expect(canRetry('unavailable')).toBe(true);
    expect(canRetry('not-set-up')).toBe(false);
    expect(canRetry('ended')).toBe(false);
  });
});

describe('joinMeet', () => {
  it('asks for a session and hands it to the call engine, with video', async () => {
    server.route('POST', '/api/meet/m%201/token', () => ({ url: 'wss://lk.test', token: 'tok', room: 'aird-meet-m 1', conversation_id: 'c9' }));
    await joinMeet({ id: 'm 1' }, 'Team sync', 'ana');
    expect(server.writes()).toEqual([{ method: 'POST', path: '/api/meet/m%201/token', body: {} }]);
    expect(joinMeeting).toHaveBeenCalledWith({ url: 'wss://lk.test', token: 'tok', mode: 'video', conversation_id: 'c9' }, 'Team sync', expect.anything());
    // Only what the engine needs from Meet: chat's always-on layer adds the in-call chat.
    const context = vi.mocked(joinMeeting).mock.calls[0]?.[2] ?? {};
    expect(Object.keys(context).sort((a, b) => a.localeCompare(b))).toEqual(['api', 'me', 'sendWs']);
    expect(context.me).toBe('ana');
  });

  it('leaves out an empty chat id', async () => {
    server.route('POST', '/api/meet/m1/token', () => ({ url: 'wss://lk.test', token: 'tok', room: 'r', conversation_id: '' }));
    await joinMeet({ id: 'm1' }, 'Standup', 'ana');
    expect(vi.mocked(joinMeeting).mock.calls[0]?.[0]).toEqual({ url: 'wss://lk.test', token: 'tok', mode: 'video' });
  });

  it('refuses while another call is on, without asking the server', async () => {
    server.route('POST', '/api/meet/m1/token', () => ({}));
    vi.mocked(callsLoaded).mockReturnValue(true);
    vi.mocked(callState).mockReturnValue({ ...IDLE, phase: 'live' });
    await expect(joinMeet({ id: 'm1' }, 'Standup', 'ana')).rejects.toMatchObject({ problem: 'busy' });
    expect(server.requests).toEqual([]);
    expect(joinMeeting).not.toHaveBeenCalled();
  });

  it('stops at the server when calls are not set up (503)', async () => {
    server.failNext({ status: 503, error: 'LiveKit not configured' });
    const failure: unknown = await joinMeet({ id: 'm1' }, 'Standup', 'ana').catch((error: unknown) => error);
    expect(joinProblem(failure)).toBe('not-set-up');
    expect(joinMeeting).not.toHaveBeenCalled();
  });
});

describe('joining an end-to-end meeting (docs/build-notes/e2ee-built-H.md)', () => {
  const required = () => new EngineError({ code: 'conflict', status: 409, reason: 'e2ee_required', message: "This call is end-to-end encrypted, and this device doesn't have its key yet." });

  /** The server's answer: 409 without "e2ee": true, the session with `e2ee` with it. */
  function e2eMeeting(epoch = 4): void {
    server.route('POST', '/api/meet/m1/token', (request) => {
      if ((request.body as { e2ee?: unknown } | undefined)?.e2ee !== true) throw required();
      return { url: 'wss://lk.test', token: 'tok', room: 'aird-meet-m1', conversation_id: 'c9', e2ee: { space: 'meet:m1', epoch } };
    });
  }

  it('asks again saying it encrypts, and hands the engine the room and the space it worked out', async () => {
    e2eMeeting();
    vi.mocked(callE2EEHooks.canJoin).mockResolvedValue('');
    await joinMeet({ id: 'm1' }, 'Board', 'ana');
    expect(server.writes()).toEqual([
      { method: 'POST', path: '/api/meet/m1/token', body: {} },
      { method: 'POST', path: '/api/meet/m1/token', body: { e2ee: true } },
    ]);
    expect(callE2EEHooks.canJoin).toHaveBeenCalledWith('meet:m1');
    expect(joinMeeting).toHaveBeenCalledWith(
      { url: 'wss://lk.test', token: 'tok', mode: 'video', conversation_id: 'c9', room: 'aird-meet-m1', e2ee: { space: 'meet:m1', epoch: 4 } },
      'Board',
      expect.anything(),
    );
    expect(meetRoom('m1')).toBe('aird-meet-m1');
  });

  it('stops with words for each reason this device can’t join, before the second ask', async () => {
    e2eMeeting();
    for (const [problem, expected] of [
      ['no_key', 'e2ee-no-key'],
      ['unsupported', 'e2ee-browser'],
      ['stale_link', 'e2ee-old-link'],
    ] as const) {
      vi.mocked(callE2EEHooks.canJoin).mockResolvedValue(problem);
      const failure: unknown = await joinMeet({ id: 'm1' }, 'Board', 'ana').catch((error: unknown) => error);
      expect(joinProblem(failure)).toBe(expected);
      expect(canRetry(expected)).toBe(false);
    }
    expect(server.writes().every((write) => JSON.stringify(write.body) === '{}')).toBe(true);
    expect(joinMeeting).not.toHaveBeenCalled();
  });

  it('keeps a call key from the address (a link with the call key) for this meeting', async () => {
    e2eMeeting(5);
    vi.mocked(callE2EEHooks.canJoin).mockResolvedValue('');
    const key = b64u(new Uint8Array(32).fill(5));
    history.replaceState(null, '', `/meet/k7#ck=${key}&ce=5`);
    await joinMeet({ id: 'm1' }, 'Board', 'ana');
    expect(guestKeyFor('meet:m1')).toEqual({ key, epoch: 5 });
    expect(guestKeyFor('meet:m2')).toBeNull();
  });

  it('changes nothing for a plain meeting with the flag off: no second ask, no room, no e2ee', async () => {
    server.route('POST', '/api/meet/m1/token', () => ({ url: 'wss://lk.test', token: 'tok', room: 'aird-meet-m1', conversation_id: '' }));
    await joinMeet({ id: 'm1', e2e: true }, 'Standup', 'ana');
    expect(server.writes()).toEqual([{ method: 'POST', path: '/api/meet/m1/token', body: {} }]);
    expect(callE2EEHooks.canJoin).not.toHaveBeenCalled();
    expect(callE2EEHooks.expects).not.toHaveBeenCalled();
    expect(guestKeyFor('meet:m1')).toBeNull();
    expect(vi.mocked(joinMeeting).mock.calls[0]?.[0]).toEqual({ url: 'wss://lk.test', token: 'tok', mode: 'video' });
  });

  describe('a plain answer for a meeting this device knows is end-to-end (a downgrade)', () => {
    const plain = () => server.route('POST', '/api/meet/m1/token', () => ({ url: 'wss://lk.test', token: 'tok', room: 'aird-meet-m1', conversation_id: '' }));
    const refusedWith = async (meeting: { id: string; e2e?: boolean }) => joinProblem(await joinMeet(meeting, 'Board', 'ana').catch((error: unknown) => error));

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    it('is refused when the address carries the call key', async () => {
      plain();
      history.replaceState(null, '', `/meet/k7#ck=${b64u(new Uint8Array(32).fill(3))}&ce=3`);
      expect(await refusedWith({ id: 'm1' })).toBe('e2ee-downgrade');
      expect(joinMeeting).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalled();
    });

    it('is refused for a meeting with a sealed title, or one this device’s keys know is end-to-end', async () => {
      plain();
      flag.on = true;
      vi.mocked(callE2EEHooks.expects).mockResolvedValue(false);
      expect(await refusedWith({ id: 'm1', e2e: true })).toBe('e2ee-downgrade');
      vi.mocked(callE2EEHooks.expects).mockResolvedValue(true);
      expect(await refusedWith({ id: 'm1' })).toBe('e2ee-downgrade');
      expect(callE2EEHooks.expects).toHaveBeenCalledWith('meet:m1', { flagOn: true });
      expect(joinMeeting).not.toHaveBeenCalled();
    });

    it('joins a plain meeting nobody expects to be end-to-end', async () => {
      plain();
      flag.on = true;
      vi.mocked(callE2EEHooks.expects).mockResolvedValue(false);
      await joinMeet({ id: 'm1', e2e: false }, 'Standup', 'ana');
      expect(joinMeeting).toHaveBeenCalled();
    });
  });

  it('tells the e2ee refusal from other 409s', () => {
    expect(isE2EERequired(required())).toBe(true);
    expect(isE2EERequired(new EngineError({ code: 'conflict', status: 409, message: 'Call ended' }))).toBe(false);
    expect(isE2EERequired(new Error('e2ee_required'))).toBe(false);
  });
});

describe('the context the call engine gets', () => {
  it('sends the engine’s JSON bodies once, not as a string inside JSON', async () => {
    server.route('POST', '/api/chat/conversations/c1/call', () => ({ call_id: 'k1', url: 'wss://lk.test', token: 't' }));
    const api = callsContext('ana').api;
    expect(api).toBeDefined();
    const reply = await api?.('/api/chat/conversations/c1/call', { method: 'POST', body: JSON.stringify({ mode: 'video', invite: false }) });
    expect(server.writes()).toEqual([{ method: 'POST', path: '/api/chat/conversations/c1/call', body: { mode: 'video', invite: false } }]);
    expect(reply).toMatchObject({ call_id: 'k1' });
  });

  it('passes object bodies as JSON and reads replies that are not objects as empty', async () => {
    server.route('PUT', '/api/x', () => ['not', 'an', 'object']);
    const reply = await callsContext('ana').api?.('/api/x', { method: 'PUT', body: { a: 1 } });
    expect(server.writes()).toEqual([{ method: 'PUT', path: '/api/x', body: { a: 1 } }]);
    expect(reply).toEqual({});
  });

  it('sends signalling frames on the page’s chat socket', () => {
    const socket: FakeSocket = { send: vi.fn(() => true), subscribe: vi.fn(() => () => undefined), connect: vi.fn() };
    pageGlobals.AirdChatWS = socket;
    const sendWs = callsContext('ana').sendWs;
    expect(sendWs?.({ type: 'call_hangup', call_id: 'k1' })).toBe(true);
    expect(socket.send).toHaveBeenCalledWith({ type: 'call_hangup', call_id: 'k1' });
    expect(sendWs?.({ call_id: 'no type' })).toBe(false);
    delete pageGlobals.AirdChatWS;
    expect(sendWs?.({ type: 'call_hangup' })).toBe(false);
  });
});
