// What the kept call engine (aird/static/js/chat-calls.js) and lib/calls say to
// each other about end-to-end call media (docs/build-notes/e2ee-built-H.md). Plain data and
// functions only: the engine is JavaScript and gets these through its context
// (initCalls({ callE2EE })).

/** Why a call that is end-to-end can't be joined from here. */
export type CallE2EEProblem =
  /** This device holds no key for the space, and there is no call key from a link. */
  | 'no_key'
  /** The browser can't transform media frames (no insertable streams or RTCRtpScriptTransform). */
  | 'unsupported'
  /** The link's call key is from an older epoch than the space's newest one. */
  | 'stale_link'
  /** LiveKit's encryption worker didn't start. */
  | 'worker'
  /** The server answered a plain call for a space this device knows is end-to-end (a downgrade). */
  | 'downgrade';

/** The token answer's `e2ee` (POST …/call, POST /api/meet/{id}/token): the call is end-to-end. */
export interface CallE2EESession {
  /** The space the server named; the engine uses the one it worked out itself (chat:<cid>, meet:<id>). */
  readonly space: string;
  /** The newest epoch the server knows for the space. */
  readonly epoch?: number;
}

/** Something about another person's media (or this device's) that the call screen should say. */
export interface CallTrouble {
  /** The LiveKit participant identity; '' for this device. */
  readonly identity: string;
  /** decrypt: their frames don't open with the call key. local: this device's encryption reported an error. */
  readonly kind: 'decrypt' | 'local';
}

export interface CallE2EEOpenArgs {
  /** The LiveKit room name; the call key is bound to it (format §10). */
  readonly room: string;
  /** chat:<conversationId> or meet:<meetId>, as the engine worked it out. */
  readonly space: string;
  /** The token answer's epoch, to tell a link's out-of-date call key. */
  readonly serverEpoch?: number;
  /** The vendored livekit-client module the engine loaded. */
  readonly livekit: unknown;
  readonly onTrouble?: (trouble: CallTrouble) => void;
}

/** One call's encryption: what the Room needs, and the epoch it follows. */
export interface CallE2EE {
  /** Spread into `new Room({...})`. */
  readonly roomOptions: { readonly encryption: { readonly keyProvider: unknown; readonly worker: Worker } };
  /** The key came from a link (#ck=), not from this device's keys. */
  readonly guest: boolean;
  /** The epoch whose key this device sends with. */
  epoch(): number;
  keyIndex(): number;
  /** Before connect(): turn encryption on and wait for the worker. Rejects with CallE2EEError('worker'). */
  start(room: unknown): Promise<void>;
  /** Look for a newer epoch now (it also runs on a timer and after frames fail to open). */
  check(): Promise<void>;
  /** The call ended. */
  close(): void;
}

export interface CallE2EEHooks {
  /** '' when this device can join an end-to-end call in `space`, or why not. */
  readonly canJoin: (space: string) => Promise<CallE2EEProblem | ''>;
  /**
   * Whether this device knows `space` is end-to-end: then a token answer without
   * `e2ee` is a downgrade and the call must not go ahead. False at once with the flag
   * off; with it on, waits up to 5 s for lib/e2ee to start (right after page load).
   */
  readonly expects: (space: string, options?: { readonly flagOn?: boolean }) => Promise<boolean>;
  /** Rejects with a CallE2EEError (name 'CallE2EEError', `problem`). */
  readonly open: (args: CallE2EEOpenArgs) => Promise<CallE2EE>;
}
