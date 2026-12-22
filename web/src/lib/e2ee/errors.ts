// The errors lib/e2ee throws, each with a code the screens can turn into words
// (docs/e2ee-api.md §7 and the codes below).
export type E2EEErrorCode =
  | 'disabled'
  | 'locked'
  | 'no_key'
  | 'not_member'
  | 'key_change'
  | 'not_e2e'
  | 'bad_kit'
  | 'bad_code'
  | 'wrong_secret'
  | 'no_unlock'
  | 'passkey_unsupported'
  | 'passkey_cancelled'
  | 'fingerprint_mismatch'
  | 'not_yours'
  | 'exists'
  | 'unlock_unsigned'
  | 'device_unknown'
  | 'bad_file'
  /** Resetting needs a sign-in less than 10 minutes old: sign in again. */
  | 'fresh_sign_in'
  /** The server's admin recovery key didn't pass this device's checks (format §3.2); never shown to the person. */
  | 'admin_key_refused'
  /** The admin recovery kit's words are wrong, or aren't the kit of the server's current key. */
  | 'kit_wrong'
  /** The account isn't managed, or has no admin lock for the current recovery key yet. */
  | 'no_lock';

export class E2EEError extends Error {
  readonly code: E2EEErrorCode;
  constructor(code: E2EEErrorCode, message?: string) {
    super(message ?? `e2ee: ${code}`);
    this.name = 'E2EEError';
    this.code = code;
  }
}

export function isE2EEError(error: unknown, code?: E2EEErrorCode): error is E2EEError {
  return error instanceof E2EEError && (code === undefined || error.code === code);
}
