// Calls, kept as they are in aird/static/js/chat-calls.js: the state machine,
// call_* signalling, LiveKit, quality and codecs, Krisp and backgrounds, the
// aird.call data topic and the in-call overlay (#chatCallOverlay) it builds.
// The new UI draws only the parts around it: call buttons, the group-call
// picker, the incoming popup and call state in the chat list and thread. It
// reads the engine through callSnapshot() and the window 'aird-call-state'
// event (additive hooks in chat-calls.js).
//
// The engine is loaded on demand as its own chunk (it pulls LiveKit lazily).
// Calling init again only merges the context, as the engine allows.
import type * as CallsEngine from '@legacy/chat-calls.js';
import type { LegacyCallSnapshot, LegacyCallsContext } from '@legacy/chat-calls.js';
import { registerBusy } from '../../busy';
import { callE2EEHooks } from '../../calls/hooks';

export type CallMode = 'audio' | 'video';
export type CallPhase = LegacyCallSnapshot['phase'];
export type CallState = LegacyCallSnapshot;
export type CallInvite = NonNullable<LegacyCallSnapshot['incoming']>;
export type CallsContext = LegacyCallsContext;

/** A call's server session (POST …/call or /api/meet/{id}/token). */
export interface CallSession {
  readonly url: string;
  readonly token: string;
  readonly mode?: CallMode;
  readonly conversation_id?: string;
}

type Engine = typeof CallsEngine;

const IDLE: CallState = {
  phase: 'idle',
  mode: 'audio',
  callId: '',
  conversationId: '',
  incoming: null,
  minimized: false,
  status: '',
  ending: false,
};

let loading: Promise<Engine> | null = null;
let loaded: Engine | null = null;
let inited = false;

/** Whether this person may make calls (set by the page from the voice_video plugin). */
export function callsEnabled(): boolean {
  return (globalThis as { __AIRD_CALLS_ENABLED__?: unknown }).__AIRD_CALLS_ENABLED__ === true;
}

function load(): Promise<Engine> {
  loading ??= import('@legacy/chat-calls.js').then((engine) => {
    loaded = engine;
    return engine;
  });
  return loading;
}

/**
 * Start (or update) the call engine. The engine's own incoming modal is hidden
 * (html[data-call-incoming="external"], see chat.css) because the new UI shows
 * its own popup; ringing, accept and decline stay in the engine.
 */
export async function initCallsEngine(context: CallsContext, options: { readonly always?: boolean } = {}): Promise<void> {
  if (!callsEnabled() && options.always !== true) return;
  document.documentElement.dataset['callIncoming'] = 'external';
  const engine = await load();
  // End-to-end call media (lib/calls, builder H): used only when a token answer says `e2ee`.
  engine.initCalls({ callE2EE: callE2EEHooks, ...context });
  // A reload would drop the call: the shell's automatic ones wait for it to end.
  if (!inited) registerBusy(() => callState().phase !== 'idle');
  inited = true;
}

export function callsLoaded(): boolean {
  return loaded !== null;
}

/** Where the engine is now (idle until it has loaded). */
export function callState(): CallState {
  return loaded ? loaded.callSnapshot() : IDLE;
}

function isState(value: unknown): value is CallState {
  return typeof value === 'object' && value !== null && typeof (value as { phase?: unknown }).phase === 'string';
}

/** Every change of phase, status, incoming call or minimised state. */
export function onCallState(listener: (state: CallState) => void): () => void {
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (isState(detail)) listener(detail);
  };
  globalThis.addEventListener('aird-call-state', handler);
  return () => globalThis.removeEventListener('aird-call-state', handler);
}

/** Call everyone in a conversation. Call from a click: it asks for the mic or camera at once. */
export function startCall(conversationId: string, mode: CallMode): void {
  if (loaded) {
    loaded.startConversationCall(conversationId, mode);
    return;
  }
  void load().then((engine) => engine.startConversationCall(conversationId, mode));
}

/** Call some members of the open group. */
export function startGroupCall(mode: CallMode, invitees: readonly string[]): void {
  if (!invitees.length) return;
  if (loaded) {
    loaded.startGroupCall(mode, invitees);
    return;
  }
  void load().then((engine) => engine.startGroupCall(mode, invitees));
}

interface CallGlobals {
  __AIRD_ACCEPT_CALL__?: (payload: Record<string, unknown>) => void;
  __AIRD_REJECT_CALL__?: (payload: Record<string, unknown>) => void;
}

function invitePayload(invite: CallInvite): Record<string, unknown> {
  return { type: 'call_invite', ...invite };
}

/** Answer the ringing call. Call from a click (the engine asks for the mic in the same turn). */
export function acceptCall(invite: CallInvite): boolean {
  const accept = (globalThis as CallGlobals).__AIRD_ACCEPT_CALL__;
  if (typeof accept !== 'function') return false;
  accept(invitePayload(invite));
  return true;
}

export function declineCall(invite: CallInvite): boolean {
  const reject = (globalThis as CallGlobals).__AIRD_REJECT_CALL__;
  if (typeof reject !== 'function') return false;
  reject(invitePayload(invite));
  return true;
}

/** Join a meeting room (Meet) with a session from POST /api/meet/{id}/token. */
export async function joinMeeting(session: CallSession, title: string, context: CallsContext = {}): Promise<void> {
  if (!inited) await initCallsEngine(context, { always: true });
  const engine = await load();
  await engine.joinStandaloneCall(session, { title });
}

export function setCallMinimized(on: boolean): void {
  loaded?.setCallMinimized(on);
}
