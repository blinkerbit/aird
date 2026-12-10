// Joining a meeting: ask the server for a room session, then hand it to the
// kept call engine (aird/static/js/chat-calls.js), which draws the call.
//
// The context below is only what the engine needs when Meet is the first to
// start it. Chat's always-on layer starts it with more (the in-call chat), and
// the engine merges contexts, so nothing here may assume it is alone.
import type { RequestOptions } from '@engine';
import { getEngine, isEngineError } from '@engine';
import { callsLoaded, callState, joinMeeting } from '@lib/legacy/chat/calls';
import type { CallsContext } from '@lib/legacy/chat/calls';
import { chatSocket } from '@lib/legacy/chat/socket';
import type { Meeting } from './api';
import { meetingSession } from './api';

/** Why joining failed, as the person should hear it. */
export type JoinProblem =
  /** LiveKit isn't configured on this server (503). */
  | 'not-set-up'
  /** The server is busy or Meet is off (503, 404). */
  | 'unavailable'
  /** Not invited (403). */
  | 'forbidden'
  /** May see it through a read-only tag, but joining needs write access (410). */
  | 'view-only'
  /** Ended or past its 48 hours (410). */
  | 'ended'
  /** Deleted (410 Not found). */
  | 'gone'
  /** Already in a call on this page. */
  | 'busy'
  | 'offline'
  | 'other';

export class JoinError extends Error {
  constructor(readonly problem: JoinProblem) {
    super(problem);
    this.name = 'JoinError';
  }
}

function afterGone(message: string): JoinProblem {
  if (message === 'Not found') return 'gone';
  if (message.startsWith('Write access')) return 'view-only';
  return 'ended';
}

export function joinProblem(error: unknown): JoinProblem {
  if (error instanceof JoinError) return error.problem;
  if (!isEngineError(error)) return 'other';
  if (error.code === 'offline' || error.code === 'timeout') return 'offline';
  if (error.status === 503) return error.message.includes('LiveKit') ? 'not-set-up' : 'unavailable';
  if (error.status === 404) return 'unavailable';
  if (error.status === 403) return 'forbidden';
  if (error.status === 410) return afterGone(error.message);
  return 'other';
}

/** Problems worth another try without changing anything. */
export function canRetry(problem: JoinProblem): boolean {
  return problem === 'unavailable' || problem === 'offline' || problem === 'other';
}

interface ApiInit {
  readonly method?: string;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/**
 * The engine sends bodies already JSON-encoded. Encoding them again (as the
 * old Meet page did) made the server see a string and fail the call.
 */
function payload(body: unknown): Pick<RequestOptions, 'json' | 'body'> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'string') return { json: body };
  try {
    return { json: JSON.parse(body) as unknown };
  } catch {
    return { body };
  }
}

async function callsApi(path: string, init: ApiInit = {}): Promise<Record<string, unknown>> {
  const reply = await getEngine().http.request<unknown>(path, { method: init.method ?? 'GET', ...payload(init.body) });
  return typeof reply === 'object' && reply !== null && !Array.isArray(reply) ? (reply as Record<string, unknown>) : {};
}

function sendFrame(frame: Record<string, unknown>): boolean {
  const type = frame['type'];
  return typeof type === 'string' && chatSocket().send({ ...frame, type });
}

/** What the call engine needs from this page. No in-call chat here: chat's always-on layer adds it. */
export function callsContext(me: string): CallsContext {
  return { me, api: callsApi, sendWs: sendFrame };
}

/**
 * Join with camera and microphone, as the old Meet page did. Call from a
 * click: the engine asks for the camera on the way.
 */
export async function joinMeet(meeting: Pick<Meeting, 'id'>, title: string, me: string): Promise<void> {
  if (callsLoaded() && callState().phase !== 'idle') throw new JoinError('busy');
  const session = await meetingSession(meeting.id);
  await joinMeeting(
    {
      url: session.url,
      token: session.token,
      mode: 'video',
      ...(session.conversationId ? { conversation_id: session.conversationId } : {}),
    },
    title,
    callsContext(me),
  );
}
