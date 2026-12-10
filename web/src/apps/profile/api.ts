// Profile's server calls. /api/account/* is new (aird/next/account/api.py, its
// formats in aird/next/account/wire.json, which the server tests check); the
// photo, passkey and push calls reuse the endpoints the old page used.
import { EngineError, getEngine } from '@engine';

export type PasswordKind = 'local' | 'authentik' | 'ldap' | 'none';

export interface RecoveryEmailState {
  readonly email: string | null;
  /** The new address waiting for its code. */
  readonly pending: string | null;
  /** Aird mail's own domain: a recovery email must be outside it. */
  readonly domain: string;
}

export interface AvatarState {
  readonly url: string;
  readonly hasPhoto: boolean;
  readonly color: number;
  readonly colors: readonly string[];
}

export interface AccountOverview {
  readonly username: string;
  readonly displayName: string;
  readonly role: 'admin' | 'user';
  /** Signed in with an access token: there is no account to manage. */
  readonly token: boolean;
  readonly createdAt: string | null;
  readonly lastLogin: string | null;
  readonly password: { readonly kind: PasswordKind; readonly url: string | null };
  readonly recovery: RecoveryEmailState | null;
  readonly storage: { readonly usedBytes: number; readonly quotaBytes: number } | null;
  readonly avatar: AvatarState | null;
  /** Aird's own passkeys are on for this server. */
  readonly passkeys: boolean;
  /** Aird mail is on. */
  readonly mail: boolean;
}

export interface AppPassword {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string | null;
}

export interface AppPasswordList {
  readonly hasMailbox: boolean;
  /** False when the mail server did not answer (the list may be missing some). */
  readonly reachable: boolean;
  readonly login: string | null;
  readonly items: readonly AppPassword[];
}

export interface AppPasswordMade {
  readonly label: string;
  readonly secret: string;
  readonly login: string | null;
}

export interface CalendarCopy {
  readonly id: number;
  readonly label: string;
  readonly host: string;
}

export interface AccountMail {
  readonly address: string | null;
  readonly hasMailbox: boolean;
  /** The mailbox's size limit and how many messages it may send a day (server settings). */
  readonly quotaBytes: number;
  readonly sendPerDay: number;
  readonly shared: readonly { readonly address: string; readonly name: string }[];
  readonly feedUrl: string;
  readonly webcalUrl: string;
  readonly calendarCopies: readonly CalendarCopy[];
}

export interface AccountSession {
  /** Names the session for signing it out; can't be used to sign in. */
  readonly handle: string;
  readonly client: 'web' | 'android';
  /** The browser's user agent. */
  readonly device: string;
  readonly ip: string | null;
  readonly createdAt: string | null;
  readonly lastActiveAt: string | null;
  readonly expiresAt: string | null;
  readonly current: boolean;
}

export interface Passkey {
  readonly id: number;
  readonly credentialId: string;
  readonly nickname: string | null;
  readonly createdAt: string | null;
  readonly lastUsedAt: string | null;
}

const http = () => getEngine().http;

export const loadOverview = () => http().get<AccountOverview>('/api/account');

export const changePassword = (current: string, next: string) =>
  http().post<{ readonly signedOutOthers: number }>('/api/account/password', { current, new: next });

export const sendRecoveryCode = (email: string) => http().post<RecoveryEmailState>('/api/account/recovery-email', { email });
export const confirmRecoveryCode = (code: string) => http().post<RecoveryEmailState>('/api/account/recovery-email/confirm', { code });
export const cancelRecoveryChange = () => http().del<RecoveryEmailState>('/api/account/recovery-email/pending');

export const loadAppPasswords = () => http().get<AppPasswordList>('/api/account/app-passwords');
export const makeAppPassword = (label: string) => http().post<AppPasswordMade>('/api/account/app-passwords', { label });
export const revokeAppPassword = (id: string) => http().del<void>(`/api/account/app-passwords/${encodeURIComponent(id)}`, { expect: 'none' });

export const loadMail = () => http().get<AccountMail>('/api/account/mail');
export const addCalendarCopy = (copy: { label: string; url: string; username: string; password: string }) =>
  http().post<CalendarCopy>('/api/account/calendar-copies', copy);
export const removeCalendarCopy = (id: number) => http().del<void>(`/api/account/calendar-copies/${id}`, { expect: 'none' });

export const loadSessions = () => http().get<{ readonly items: readonly AccountSession[] }>('/api/account/sessions');
export const endSession = (handle: string) => http().del<{ readonly signedOut: boolean }>(`/api/account/sessions/${handle}`);
export const endOtherSessions = () => http().post<{ readonly signedOut: number }>('/api/account/sessions/sign-out-others');

export const nominate = (email: string) => http().post<{ readonly email: string }>('/api/account/nominations', { email });

/** The photo: a square crop of the picture, as fractions of its width and height. */
export interface Crop {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export async function uploadPhoto(file: Blob, crop: Crop): Promise<{ readonly url: string }> {
  const form = new FormData();
  form.append('avatar', file, file instanceof File ? file.name : 'photo.jpg');
  form.append('crop_x', crop.x.toFixed(5));
  form.append('crop_y', crop.y.toFixed(5));
  form.append('crop_w', crop.w.toFixed(5));
  form.append('crop_h', crop.h.toFixed(5));
  form.append('_xsrf', http().xsrf());
  return http().post<{ readonly url: string }>('/api/profile/avatar', undefined, { body: form, timeoutMs: 120_000 });
}

export function setPhotoColour(index: number): Promise<{ readonly url: string; readonly photo: boolean }> {
  return avatarStyle({ action: 'color', color: String(index) });
}

export function removePhoto(): Promise<{ readonly url: string; readonly photo: boolean }> {
  return avatarStyle({ action: 'remove_photo' });
}

function avatarStyle(fields: Record<string, string>): Promise<{ readonly url: string; readonly photo: boolean }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  form.append('_xsrf', http().xsrf());
  return http().post('/api/profile/avatar/style', undefined, { body: form });
}

export const loadPasskeys = () => http().get<{ readonly credentials: readonly Passkey[] }>('/api/webauthn/credentials');
export const removePasskey = (id: number) => http().del<{ readonly ok: boolean }>(`/api/webauthn/credentials/${id}`);

/** The stable code in an error's detail ("password_wrong", "code_wrong:2"), or ''. */
export function errorCode(error: unknown): string {
  if (error instanceof EngineError) return error.message.split(':')[0] ?? '';
  return '';
}

/** The number after the colon in a detail like "code_wrong:2", or null. */
export function errorNumber(error: unknown): number | null {
  if (!(error instanceof EngineError)) return null;
  const [, number] = error.message.split(':');
  const value = Number(number);
  return number !== undefined && Number.isFinite(value) ? value : null;
}

export function errorStatus(error: unknown): number | undefined {
  return error instanceof EngineError ? error.status : undefined;
}
