// JSCalendar (RFC 8984) and JMAP for Calendars objects, as Stalwart serves them
// through Aird's gateway. Only the parts the calendar reads or writes are typed;
// everything else on a record is kept as it is when the record is changed.

/** A wall-clock date and time without a zone: 'YYYY-MM-DDTHH:MM:SS'. */
// eslint-disable-next-line sonarjs/redundant-type-aliases -- names JSCalendar's zoneless date-time
export type LocalDateTime = string;

export type Weekday = 'mo' | 'tu' | 'we' | 'th' | 'fr' | 'sa' | 'su';

export interface NDay {
  readonly '@type'?: 'NDay';
  readonly day: Weekday;
  /** 1 = first in the month (or year), -1 = last. */
  readonly nthOfPeriod?: number;
}

export type Frequency = 'yearly' | 'monthly' | 'weekly' | 'daily' | 'hourly' | 'minutely' | 'secondly';

export interface RecurrenceRule {
  readonly '@type'?: 'RecurrenceRule';
  readonly frequency: Frequency;
  readonly interval?: number;
  readonly rscale?: string;
  readonly skip?: 'omit' | 'backward' | 'forward';
  readonly firstDayOfWeek?: Weekday;
  readonly byDay?: readonly NDay[];
  readonly byMonthDay?: readonly number[];
  /** Month numbers as strings ('1'…'12', '3L' for leap months, which the Gregorian calendar never uses). */
  readonly byMonth?: readonly string[];
  readonly byYearDay?: readonly number[];
  readonly byWeekNo?: readonly number[];
  readonly byHour?: readonly number[];
  readonly byMinute?: readonly number[];
  readonly bySecond?: readonly number[];
  readonly bySetPosition?: readonly number[];
  readonly count?: number;
  /** Inclusive, in the event's time zone. */
  readonly until?: LocalDateTime;
}

export interface OffsetTrigger {
  readonly '@type': 'OffsetTrigger';
  /** Signed duration, '-PT15M' is 15 minutes before. */
  readonly offset: string;
  readonly relativeTo?: 'start' | 'end';
}

export interface AbsoluteTrigger {
  readonly '@type': 'AbsoluteTrigger';
  /** UTCDateTime. */
  readonly when: string;
}

export interface Alert {
  readonly '@type'?: 'Alert';
  readonly trigger: OffsetTrigger | AbsoluteTrigger | { readonly '@type': string };
  readonly action?: 'display' | 'email';
  readonly acknowledged?: string;
}

export type ParticipationStatus = 'needs-action' | 'accepted' | 'declined' | 'tentative' | 'delegated';

export interface Participant {
  readonly '@type'?: 'Participant';
  readonly name?: string;
  readonly email?: string;
  readonly description?: string;
  /** 'mailto:…' — how the server schedules with this person. */
  readonly calendarAddress?: string;
  readonly sendTo?: Readonly<Record<string, string>>;
  readonly kind?: 'individual' | 'group' | 'location' | 'resource' | 'unknown';
  /** owner, attendee, optional, informational, chair, contact. */
  readonly roles?: Readonly<Record<string, boolean>>;
  readonly participationStatus?: ParticipationStatus;
  readonly participationComment?: string;
  readonly expectReply?: boolean;
  readonly scheduleAgent?: 'server' | 'client' | 'none';
}

export interface EventLocation {
  readonly '@type'?: 'Location';
  readonly name?: string;
  readonly description?: string;
  readonly coordinates?: string;
}

export interface VirtualLocation {
  readonly '@type'?: 'VirtualLocation';
  readonly name?: string;
  readonly description?: string;
  readonly uri: string;
  readonly features?: Readonly<Record<string, boolean>>;
}

export interface EventLink {
  readonly '@type'?: 'Link';
  readonly href?: string;
  readonly blobId?: string;
  readonly contentType?: string;
  readonly size?: number;
  readonly rel?: string;
  readonly title?: string;
}

/** A JSCalendar patch: JSON-pointer-ish paths to new values (null removes). */
export type EventPatch = Readonly<Record<string, unknown>>;

export interface CalendarEvent {
  readonly id: string;
  readonly '@type'?: 'Event';
  readonly uid?: string;
  readonly calendarIds?: Readonly<Record<string, boolean>>;
  readonly title?: string;
  readonly description?: string;
  /** 'text/html' when the description is HTML (Outlook and Google invites); plain text otherwise. */
  readonly descriptionContentType?: string;
  readonly start?: LocalDateTime;
  /** IANA zone; absent or null means floating (the same wall-clock time everywhere). */
  readonly timeZone?: string | null;
  /** ISO 8601 duration; 'PT0S' when absent. */
  readonly duration?: string;
  readonly showWithoutTime?: boolean;
  readonly status?: 'confirmed' | 'cancelled' | 'tentative';
  readonly freeBusyStatus?: 'free' | 'busy';
  readonly privacy?: 'public' | 'private' | 'secret';
  readonly color?: string;
  readonly keywords?: Readonly<Record<string, boolean>>;
  readonly locations?: Readonly<Record<string, EventLocation>>;
  readonly virtualLocations?: Readonly<Record<string, VirtualLocation>>;
  readonly links?: Readonly<Record<string, EventLink>>;
  readonly participants?: Readonly<Record<string, Participant>>;
  readonly organizerCalendarAddress?: string;
  /**
   * How it repeats. Stalwart 1.2.2 keeps JSCalendar 2.0's single rule here, and
   * stores RFC 8984's lists below without repeating by them. Read with rulesOf
   * and excludedRulesOf, write with rulesProps (model/recur).
   */
  readonly recurrenceRule?: RecurrenceRule | null;
  readonly recurrenceRules?: readonly RecurrenceRule[] | null;
  readonly excludedRecurrenceRule?: RecurrenceRule | null;
  readonly excludedRecurrenceRules?: readonly RecurrenceRule[] | null;
  /** Recurrence id (a LocalDateTime) to a patch for that occurrence; { excluded: true } removes it. */
  readonly recurrenceOverrides?: Readonly<Record<LocalDateTime, EventPatch>> | null;
  readonly recurrenceId?: LocalDateTime;
  readonly alerts?: Readonly<Record<string, Alert>> | null;
  readonly useDefaultAlerts?: boolean;
  readonly isDraft?: boolean;
  readonly isOrigin?: boolean;
  readonly sequence?: number;
  readonly created?: string;
  readonly updated?: string;
  readonly mayInviteSelf?: boolean;
  readonly mayInviteOthers?: boolean;
  readonly hideAttendees?: boolean;
  readonly [more: string]: unknown;
}

export interface CalendarRights {
  readonly mayReadFreeBusy?: boolean;
  readonly mayReadItems?: boolean;
  readonly mayWriteAll?: boolean;
  readonly mayWriteOwn?: boolean;
  readonly mayUpdatePrivate?: boolean;
  readonly mayRSVP?: boolean;
  readonly mayShare?: boolean;
  readonly mayDelete?: boolean;
  readonly maySetMetadata?: boolean;
}

export interface Calendar {
  readonly id: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly color?: string | null;
  readonly sortOrder?: number;
  readonly isSubscribed?: boolean;
  readonly isVisible?: boolean;
  readonly isDefault?: boolean;
  readonly includeInAvailability?: 'all' | 'attending' | 'none';
  readonly defaultAlertsWithTime?: Readonly<Record<string, Alert>> | null;
  readonly defaultAlertsWithoutTime?: Readonly<Record<string, Alert>> | null;
  readonly timeZone?: string | null;
  /** Principal id to the rights given. */
  readonly shareWith?: Readonly<Record<string, CalendarRights>> | null;
  readonly myRights?: CalendarRights;
  readonly [more: string]: unknown;
}

export interface ParticipantIdentity {
  readonly id: string;
  readonly name?: string;
  readonly calendarAddress: string;
  readonly isDefault?: boolean;
}

export interface CalendarEventNotification {
  readonly id: string;
  readonly created: string;
  readonly changedBy?: { readonly name?: string; readonly email?: string; readonly calendarAddress?: string; readonly principalId?: string };
  readonly comment?: string | null;
  readonly type: 'created' | 'updated' | 'destroyed';
  readonly calendarEventId?: string | null;
  readonly isDraft?: boolean;
  readonly event?: CalendarEvent | null;
  readonly eventPatch?: EventPatch | null;
}

export const WEEKDAYS: readonly Weekday[] = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'];

/** JS weekday number (0 = Sunday) to its JSCalendar name. */
export function weekdayName(day: number): Weekday {
  return WEEKDAYS[((day % 7) + 7) % 7] ?? 'mo';
}

export function weekdayNumber(day: Weekday): number {
  return WEEKDAYS.indexOf(day);
}
