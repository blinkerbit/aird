// Joining a meeting: ask the server for a room session, then hand it to the
// kept call engine (aird/static/js/chat-calls.js), which draws the call.
//
// The context below is only what the engine needs when Meet is the first to
// start it. Chat's always-on layer starts it with more (the in-call chat), and
// the engine merges contexts, so nothing here may assume it is alone.
//
// End-to-end meetings (docs/build-notes/e2ee-built-H.md): with the e2ee flag on, the server
// refuses a plain join of an end-to-end meeting (409 e2ee_required) before it
// starts anything. Then, if this device has the meeting's keys, or the page's
// address carries a call key (#ck=…&ce=…), it asks again saying so, and the
// engine encrypts the call. With the flag off no 409 comes and nothing changes.
import type { RequestOptions } from '@engine';
import { getEngine, isEngineError } from '@engine';
import { callE2EEHooks } from '@lib/calls/hooks';
import type * as CallsModule from '@lib/calls/e2ee';
import type { GuestKey } from '@lib/calls/e2ee';
import type { CallE2EEProblem } from '@lib/calls/types';
import { callsLoaded, callState, joinMeeting } from '@lib/legacy/chat/calls';
import type { CallSession, CallsContext } from '@lib/legacy/chat/calls';
import { chatSocket } from '@lib/legacy/chat/socket';
import type { JoinSession, Meeting } from './api';
import { meetingSession } from './api';
import { e2eeFlag, meetSpace, startedPush } from './sealed';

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
  /** End-to-end, and this device has no key for it (and the address has none). */
  | 'e2ee-no-key'
  /** End-to-end, and this browser can't encrypt calls. */
  | 'e2ee-browser'
  /** End-to-end, and the call key in the address is from before someone was removed. */
  | 'e2ee-old-link'
  /** This device knows the meeting is end-to-end, but the server answered a plain call. */
  | 'e2ee-downgrade'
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

/** A meeting's LiveKit room (as the server names it); its call key is bound to it (e2ee-format §10). */
export function meetRoom(id: string): string {
  return `aird-meet-${id}`;
}

const E2EE_PROBLEM = {
  no_key: 'e2ee-no-key',
  unsupported: 'e2ee-browser',
  stale_link: 'e2ee-old-link',
  worker: 'other',
  downgrade: 'e2ee-downgrade',
} as const satisfies Record<CallE2EEProblem, JoinProblem>;

/** The server refused a plain join: the meeting is end-to-end. */
export function isE2EERequired(error: unknown): boolean {
  return isEngineError(error) && error.status === 409 && error.reason === 'e2ee_required';
}

/** A call key in this page's address (a link with the call key), or null. Loads lib/calls only for one. */
async function addressKey(): Promise<{ readonly calls: typeof CallsModule; readonly key: GuestKey } | null> {
  const hash = globalThis.location?.hash ?? '';
  if (!hash.includes('ck=')) return null;
  const calls = await import('@lib/calls/e2ee');
  const key = calls.parseCallFragment(hash);
  return key ? { calls, key } : null;
}

/** A call key in this page's address is kept for the tab, for this meeting. */
async function keepLinkKey(space: string): Promise<void> {
  const found = await addressKey();
  found?.calls.rememberGuestKey(space, found.key);
}

/**
 * A plain answer for a meeting this device knows is end-to-end (a link with its
 * call key, a sealed title, or lib/e2ee's state of meet:<id>) is a downgrade:
 * never join it plain. With the flag off only a link with a call key counts.
 */
async function refuseDowngrade(meeting: Pick<Meeting, 'id'> & Partial<Pick<Meeting, 'e2e'>>, session: JoinSession): Promise<void> {
  if (session.e2ee) return;
  const flagOn = e2eeFlag();
  const expected = (await addressKey()) !== null || (flagOn && (meeting.e2e === true || (await callE2EEHooks.expects(meetSpace(meeting.id), { flagOn }))));
  if (!expected) return;
  console.warn('aird meet: the server answered a plain call for an end-to-end meeting; not joining', meeting.id);
  throw new JoinError('e2ee-downgrade');
}

/** The room session; for an end-to-end meeting, a second ask once this device can encrypt it. */
async function roomSession(id: string, push: Awaited<ReturnType<typeof startedPush>>): Promise<JoinSession> {
  try {
    return await meetingSession(id, push);
  } catch (error) {
    if (!isE2EERequired(error)) throw error;
    const space = meetSpace(id);
    await keepLinkKey(space);
    const problem = await callE2EEHooks.canJoin(space);
    if (problem) throw new JoinError(E2EE_PROBLEM[problem]);
    return meetingSession(id, push, true);
  }
}

/** What the engine joins with; `e2ee` names the space this page worked out, not the server. */
type MeetCallSession = CallSession & { readonly room?: string; readonly e2ee?: { readonly space: string; readonly epoch: number } };

/**
 * Join with camera and microphone, as the old Meet page did. Call from a
 * click: the engine asks for the camera on the way.
 */
export async function joinMeet(meeting: Pick<Meeting, 'id'> & Partial<Pick<Meeting, 'e2e' | 'joinPath'>>, title: string, me: string): Promise<void> {
  if (callsLoaded() && callState().phase !== 'idle') throw new JoinError('busy');
  // End-to-end: "<me> started the meeting" sealed on this device, in case this join starts the call.
  const session = await roomSession(meeting.id, await startedPush(meeting, title, me));
  await refuseDowngrade(meeting, session);
  const call: MeetCallSession = {
    url: session.url,
    token: session.token,
    mode: 'video',
    ...(session.conversationId ? { conversation_id: session.conversationId } : {}),
    ...(session.e2ee ? { room: meetRoom(meeting.id), e2ee: { space: meetSpace(meeting.id), epoch: session.e2ee.epoch } } : {}),
  };
  await joinMeeting(call, title, callsContext(me));
}
