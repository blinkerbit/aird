// Profile's server calls. /api/account/* is new (aird/next/account/api.py); its
// reply formats are shared definitions in aird/next/contracts/wire.schema.json,
// generated into @contracts/wire.generated and checked by the server tests. The
// photo, passkey and push calls reuse the endpoints the old page used.
import type {
  AccountMail,
  AccountNomination,
  AccountOverview,
  AccountPasswordChanged,
  AccountSessions,
  AppPasswordList,
  AppPasswordMade,
  CalendarCopy,
  RecoveryEmailState,
  TwoStepCodes,
  TwoStepSetup,
  TwoStepState,
} from '@contracts/wire.generated';
import { EngineError, getEngine } from '@engine';

export type { AccountMail, AccountOverview, AppPasswordList, AppPasswordMade, CalendarCopy, RecoveryEmailState, TwoStepCodes, TwoStepSetup, TwoStepState };
export type TwoStepApp = TwoStepState['apps'][number];
/** Which authenticator app the person picked; it names the app in their list. */
export type AuthenticatorChoice = 'google' | 'microsoft' | 'other';

export type AvatarState = NonNullable<AccountOverview['avatar']>;
export type AccountSession = AccountSessions['items'][number];

/** A passkey, as the old /api/webauthn/credentials endpoint lists it. */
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
  http().post<AccountPasswordChanged>('/api/account/password', { current, new: next });

/** A new address needs `confirm` (the password, or the authenticator code when two-step is on); verifying the current one doesn't. */
export const sendRecoveryCode = (email: string, confirm?: string) =>
  http().post<RecoveryEmailState>('/api/account/recovery-email', confirm ? { email, confirm } : { email });
export const confirmRecoveryCode = (code: string) => http().post<RecoveryEmailState>('/api/account/recovery-email/confirm', { code });
export const loadTwoStep = () => http().get<TwoStepState>('/api/account/two-step');
export const startTwoStep = (secret: string, app: AuthenticatorChoice) => http().post<TwoStepSetup>('/api/account/two-step/setup', { secret, app });
export const verifyTwoStep = (code: string) => http().post<TwoStepCodes>('/api/account/two-step/setup/verify', { code });
export const cancelTwoStep = () => http().del<{ ok: boolean }>('/api/account/two-step/setup');
export const newBackupCodes = (secret: string) => http().post<TwoStepCodes>('/api/account/two-step/backup-codes', { secret });
export const removeTwoStepApp = (id: string, secret: string) => http().post<TwoStepState>(`/api/account/two-step/apps/${encodeURIComponent(id)}/remove`, { secret });
export const cancelRecoveryChange = () => http().del<RecoveryEmailState>('/api/account/recovery-email/pending');

export const loadAppPasswords = () => http().get<AppPasswordList>('/api/account/app-passwords');
export const makeAppPassword = (label: string) => http().post<AppPasswordMade>('/api/account/app-passwords', { label });
export const revokeAppPassword = (id: string) => http().del<void>(`/api/account/app-passwords/${encodeURIComponent(id)}`, { expect: 'none' });

export const loadMail = () => http().get<AccountMail>('/api/account/mail');
export const addCalendarCopy = (copy: { label: string; url: string; username: string; password: string }) =>
  http().post<CalendarCopy>('/api/account/calendar-copies', copy);
export const removeCalendarCopy = (id: number) => http().del<void>(`/api/account/calendar-copies/${id}`, { expect: 'none' });

export const loadSessions = () => http().get<AccountSessions>('/api/account/sessions');
export const endSession = (handle: string) => http().del<{ readonly signedOut: boolean }>(`/api/account/sessions/${handle}`);
export const endOtherSessions = () => http().post<{ readonly signedOut: number }>('/api/account/sessions/sign-out-others');

export const nominate = (email: string) => http().post<AccountNomination>('/api/account/nominations', { email });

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
