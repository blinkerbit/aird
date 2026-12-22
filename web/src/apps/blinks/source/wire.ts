// What /api/next/blinks sends (docs/blinks-notifications-api.md, "Blinks").
// Times are ms since the epoch.

/** One person's ring in the strip: their live blinks, and how many you haven't seen. */
export interface Ring {
  readonly username: string;
  readonly name: string;
  readonly avatarUrl: string;
  readonly count: number;
  readonly unseen: number;
  readonly seenAll: boolean;
  readonly latestAt: number;
  readonly muted: boolean;
  /** Your own ring (only in `me`). */
  readonly mine: boolean;
  /** Your own ring: views of all your live blinks together. */
  readonly views?: number;
}

export interface RingsReply {
  readonly me: Ring | null;
  readonly rings: readonly Ring[];
  /** Changes whenever anything in the reply would. */
  readonly state: string;
}

export type AudienceMode = 'chats' | 'only';

export interface Audience {
  readonly mode: AudienceMode;
  /** mode 'only': these people (usernames). */
  readonly people: readonly string[];
  /** mode 'only': everyone in this tag of yours (a user tag id). */
  readonly tag: number | null;
  /** Never these people, whatever the mode. */
  readonly hide: readonly string[];
}

export type BlinkKind = 'text' | 'photo' | 'video';

export interface Blink {
  readonly id: string;
  /** The poster's username. */
  readonly by: string;
  readonly kind: BlinkKind;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** You have seen it (always true for your own). */
  readonly seen: boolean;
  /** Text blinks. */
  readonly text?: string;
  readonly bg?: number;
  readonly font?: number;
  /** Photos and videos. */
  readonly caption?: string;
  readonly mediaUrl?: string;
  readonly mediaType?: string;
  readonly width?: number;
  readonly height?: number;
  /** Videos. */
  readonly durationMs?: number;
  readonly thumbUrl?: string;
  /** Your own blinks only. */
  readonly views?: number;
  readonly audience?: Audience;
  /**
   * End to end (the e2ee flag): text and caption are sealed in `space`
   * (blink:<id>), the files are ciphertext made with its file key at `epoch`,
   * and mediaType is what they decrypt to (data/e2ee.ts).
   */
  readonly e2e?: true;
  readonly space?: string;
  readonly epoch?: number;
}

export interface PersonInfo {
  readonly username: string;
  readonly name: string;
  readonly avatarUrl: string;
  readonly muted: boolean;
}

export interface BlinkList {
  readonly person: PersonInfo;
  readonly blinks: readonly Blink[];
}

export interface Viewer {
  readonly username: string;
  readonly name: string;
  readonly avatarUrl: string;
  /** When they first saw it. */
  readonly at: number;
}

export interface ViewersReply {
  readonly id: string;
  readonly count: number;
  readonly viewers: readonly Viewer[];
}

export interface AudienceInfo {
  readonly audience: Audience;
  /** People you have accepted direct chats with. */
  readonly chats: readonly { readonly username: string; readonly name: string; readonly avatarUrl: string }[];
  /** Your user tags. A sealed name says where it opens (end to end, docs/build-notes/e2ee-built-G.md "Tags"). */
  readonly tags: readonly { readonly id: number; readonly name: string; readonly count: number; readonly nameSpace?: string; readonly nameField?: string }[];
}

/** The engine record for a ring (source 'blinks', account 'me', type 'BlinkRing'): id is the username. */
export interface RingRecord extends Ring {
  readonly id: string;
  /** Index signature for the engine's DataRecord. */
  readonly [key: string]: unknown;
}

export const BLINKS_SOURCE = 'blinks';
export const RING_TYPE = 'BlinkRing';
export const RINGS_WHERE = { source: BLINKS_SOURCE, account: 'me', type: RING_TYPE } as const;
