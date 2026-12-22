// What went wrong with keys, in plain words (docs/e2ee-api.md §7 and the
// /api/keys/* error codes). Strings live in the keys section's catalog
// (apps/keys/i18n/en.json, namespace 'keys'), like every E2EE word, so they
// read the same everywhere.
import { t } from '@lib/i18n';

/** Codes these words cover: §7's, the routes' own, and the library's. */
const CODES = new Set([
  'no_key',
  'not_member',
  'key_change',
  'plain_rejected',
  'device_removed',
  'required-app-update',
  'exists',
  'last_unlock',
  'incomplete',
  'stale_epoch',
  'not_ready',
  'disabled',
  'wrong_passphrase',
  'wrong_kit',
  'wrong_code',
  'not_found',
  'cancelled',
  'unsupported',
  'offline',
  'timeout',
  'rate_limited',
  'locked',
  'no_unlock',
  'fingerprint_mismatch',
  'not_yours',
  'bad_file',
  'fresh_sign_in',
  'no_address',
  'not_sent',
  'device_required',
  'too_many_pending',
  'recovery_required',
]);

/** lib/e2ee's own codes (E2EEError.code, lib/e2ee/errors.ts) mapped onto the words above. */
const LIBRARY: Readonly<Record<string, string>> = {
  locked: 'locked',
  not_e2e: 'failed',
  bad_kit: 'wrong_kit',
  bad_code: 'wrong_code',
  wrong_secret: 'wrong_passphrase',
  no_unlock: 'no_unlock',
  passkey_unsupported: 'unsupported',
  passkey_cancelled: 'cancelled',
  fingerprint_mismatch: 'fingerprint_mismatch',
  not_yours: 'not_yours',
  unlock_unsigned: 'wrong_passphrase',
  device_unknown: 'not_found',
  bad_file: 'bad_file',
};

/** The engine's generic codes that say more than the server's text. */
const GENERIC: Readonly<Record<string, string>> = { offline: 'offline', timeout: 'timeout', aborted: 'cancelled', rate_limited: 'rate_limited' };

function field(error: unknown, name: 'code' | 'message' | 'name'): string {
  if (!error || typeof error !== 'object') return '';
  const value = (error as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : '';
}

/** The code behind an error ('device_removed', 'cancelled', 'offline'), or ''. */
export function e2eeErrorCode(error: unknown): string {
  // A passkey prompt the person closed, or a browser that refused it.
  const name = field(error, 'name');
  if (name === 'NotAllowedError' || name === 'AbortError') return 'cancelled';
  if (name === 'NotSupportedError') return 'unsupported';
  // The server's code comes as the engine error's message ("last_unlock", "missing_wraps:…").
  const message = field(error, 'message').split(':')[0]?.trim() ?? '';
  if (CODES.has(message)) return message;
  const code = field(error, 'code');
  if (field(error, 'name') === 'E2EEError' && LIBRARY[code]) return LIBRARY[code] === 'failed' ? '' : LIBRARY[code];
  if (GENERIC[code]) return GENERIC[code];
  if (CODES.has(code)) return code;
  if (LIBRARY[code] && LIBRARY[code] !== 'failed') return LIBRARY[code];
  return '';
}

/** The words for an error, or a general line when its code is unknown. */
export function e2eeErrorText(error: unknown): string {
  const code = e2eeErrorCode(error);
  return code ? t(`keys.error.${code}`) : t('keys.error.failed');
}
