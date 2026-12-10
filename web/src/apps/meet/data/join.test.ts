// Joining: the session from the server goes to the call engine with the
// smallest context, request bodies are encoded once, and every refusal has a
// name the screen can explain.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { EngineError } from '@engine';
import type { CallState } from '@lib/legacy/chat/calls';
import { callsLoaded, callState, joinMeeting } from '@lib/legacy/chat/calls';
import { FakeServer } from '../test-server';
import { callsContext, canRetry, JoinError, joinMeet, joinProblem } from './join';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
vi.mock('@lib/legacy/chat/calls', () => ({ joinMeeting: vi.fn(), callsLoaded: vi.fn(), callState: vi.fn() }));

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
