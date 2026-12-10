// JMAP wire types (RFC 8620 and friends), as the Aird gateway serves them.

export interface JmapAccount {
  readonly name: string;
  readonly isPersonal: boolean;
  readonly isReadOnly: boolean;
  readonly accountCapabilities: Readonly<Record<string, unknown>>;
}

/** GET /api/mail/jmap: Stalwart's session, rewritten by the gateway. */
export interface JmapSession {
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly accounts: Readonly<Record<string, JmapAccount>>;
  /** Capability to the account id to use for it by default. */
  readonly primaryAccounts: Readonly<Record<string, string>>;
  readonly username: string;
  readonly apiUrl: string;
  /** Template with {accountId}, {blobId}, {name} and {type}. */
  readonly downloadUrl: string;
  /** Template with {accountId}. */
  readonly uploadUrl: string;
  readonly state: string;
}

export type Invocation = readonly [name: string, args: Readonly<Record<string, unknown>>, callId: string];

export interface JmapResponse {
  readonly methodResponses: readonly Invocation[];
  readonly sessionState: string;
  readonly createdIds?: Readonly<Record<string, string>>;
}

/** Use another call's result as an argument: { '#ids': call.ref('/ids') }. */
export interface ResultReference {
  readonly resultOf: string;
  readonly name: string;
  readonly path: string;
}

export interface SetError {
  readonly type: string;
  readonly description?: string;
  readonly properties?: readonly string[];
}

export interface UploadResult {
  readonly accountId: string;
  readonly blobId: string;
  readonly type: string;
  readonly size: number;
}

export const CAPABILITIES = {
  core: 'urn:ietf:params:jmap:core',
  mail: 'urn:ietf:params:jmap:mail',
  submission: 'urn:ietf:params:jmap:submission',
  vacation: 'urn:ietf:params:jmap:vacationresponse',
  sieve: 'urn:ietf:params:jmap:sieve',
  quota: 'urn:ietf:params:jmap:quota',
  blob: 'urn:ietf:params:jmap:blob',
  contacts: 'urn:ietf:params:jmap:contacts',
  calendars: 'urn:ietf:params:jmap:calendars',
  principals: 'urn:ietf:params:jmap:principals',
  stalwart: 'urn:stalwart:jmap',
  gateway: 'urn:aird:gateway',
} as const;

/** Method name prefix to the capability it needs (longest prefix first). */
const METHOD_CAPABILITIES: readonly (readonly [string, string])[] = [
  ['Core/', CAPABILITIES.core],
  ['Blob/', CAPABILITIES.blob],
  ['Mailbox/', CAPABILITIES.mail],
  ['Thread/', CAPABILITIES.mail],
  ['Email/', CAPABILITIES.mail],
  ['SearchSnippet/', CAPABILITIES.mail],
  ['Identity/', CAPABILITIES.submission],
  ['EmailSubmission/', CAPABILITIES.submission],
  ['VacationResponse/', CAPABILITIES.vacation],
  ['SieveScript/', CAPABILITIES.sieve],
  ['Quota/', CAPABILITIES.quota],
  ['AddressBook/', CAPABILITIES.contacts],
  ['ContactCard/parse', 'urn:ietf:params:jmap:contacts:parse'],
  ['ContactCard/', CAPABILITIES.contacts],
  ['CalendarEvent/parse', 'urn:ietf:params:jmap:calendars:parse'],
  ['CalendarEventNotification/', CAPABILITIES.calendars],
  ['CalendarEvent/', CAPABILITIES.calendars],
  ['Calendar/', CAPABILITIES.calendars],
  ['ParticipantIdentity/', CAPABILITIES.calendars],
  ['Principal/getAvailability', 'urn:ietf:params:jmap:principals:availability'],
  ['Principal/', CAPABILITIES.principals],
  ['ShareNotification/', CAPABILITIES.principals],
  ['x:', CAPABILITIES.stalwart],
];

export function capabilityFor(method: string): string | null {
  for (const [prefix, capability] of METHOD_CAPABILITIES) if (method.startsWith(prefix)) return capability;
  return null;
}

export interface CoreLimits {
  readonly maxCallsInRequest: number;
  readonly maxObjectsInGet: number;
  readonly maxObjectsInSet: number;
  readonly maxConcurrentUpload: number;
  readonly maxConcurrentRequests: number;
}

/** The limits to respect, from the session (the gateway lowers them to its own). */
export function coreLimits(session: JmapSession | null): CoreLimits {
  const core = (session?.capabilities[CAPABILITIES.core] ?? {}) as Partial<Record<keyof CoreLimits, unknown>>;
  const pick = (value: unknown, fallback: number) => (typeof value === 'number' && value >= 1 ? Math.floor(value) : fallback);
  return {
    maxCallsInRequest: pick(core.maxCallsInRequest, 16),
    maxObjectsInGet: pick(core.maxObjectsInGet, 500),
    maxObjectsInSet: pick(core.maxObjectsInSet, 500),
    maxConcurrentUpload: pick(core.maxConcurrentUpload, 4),
    maxConcurrentRequests: pick(core.maxConcurrentRequests, 4),
  };
}
