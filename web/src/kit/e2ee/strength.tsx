// How strong a passphrase is, as a meter under the field. A rough guess from
// its length and the kinds of characters in it, with repeats and runs ("aaaa",
// "1234") counted down. Under 10 characters is refused: the passphrase guards
// the account's keys, and whoever holds the server's copy can guess offline.
import type { MessageKey } from '@contracts/ui';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { TextField } from '../field';

export const PASSPHRASE_MIN = 10;

/** 0 too short or too plain (refused), 1 weak, 2 fair, 3 good, 4 strong. */
export type Strength = 0 | 1 | 2 | 3 | 4;

const POOLS: readonly [RegExp, number][] = [
  [/[a-z]/, 26],
  [/[A-Z]/, 26],
  [/\d/, 10],
  [/ /, 1],
  [/[!-/:-@[-`{-~]/, 33],
  // Letters of other scripts, emoji and the rest.
  [/[^ -~]/, 100],
];

/** Characters that only continue the one before: a repeat, or the next in a run ("ab", "21"). */
function predictable(chars: readonly string[], at: number): boolean {
  if (at === 0) return false;
  const before = chars[at - 1]?.codePointAt(0) ?? 0;
  const here = chars[at]?.codePointAt(0) ?? 0;
  return Math.abs(here - before) <= 1;
}

/** Roughly how many bits of guessing the passphrase takes. */
export function passphraseBits(passphrase: string): number {
  const chars = [...passphrase];
  if (!chars.length) return 0;
  const pool = POOLS.reduce((sum, [pattern, size]) => (pattern.test(passphrase) ? sum + size : sum), 0);
  const perChar = Math.log2(Math.max(pool, 2));
  let bits = 0;
  chars.forEach((_, at) => {
    bits += predictable(chars, at) ? 1 : perChar;
  });
  // Few different characters: much easier than its length says.
  const distinct = new Set(chars).size;
  if (distinct < 4) bits = Math.min(bits, distinct * 4);
  return bits;
}

export function passphraseStrength(passphrase: string): Strength {
  if ([...passphrase].length < PASSPHRASE_MIN) return 0;
  const bits = passphraseBits(passphrase);
  if (bits < 28) return 0;
  if (bits < 45) return 1;
  if (bits < 60) return 2;
  if (bits < 80) return 3;
  return 4;
}

/** Why a passphrase can't be used, or null when it can. */
export function passphraseProblem(passphrase: string): string | null {
  if ([...passphrase].length < PASSPHRASE_MIN) return t('keys.strength.tooShort', { count: PASSPHRASE_MIN });
  if (passphraseStrength(passphrase) === 0) return t('keys.strength.tooPlain');
  return null;
}

const LABEL: Readonly<Record<Strength, MessageKey>> = {
  0: 'keys.strength.refused',
  1: 'keys.strength.weak',
  2: 'keys.strength.fair',
  3: 'keys.strength.good',
  4: 'keys.strength.strong',
};

/** Four bars and a word; empty until something is typed. */
export function StrengthMeter({ passphrase, class: className }: Readonly<{ passphrase: string; class?: string }>) {
  const strength = passphraseStrength(passphrase);
  const typed = passphrase.length > 0;
  const label = typed ? t(LABEL[strength]) : '';
  return (
    <div class={cx('e2ee-strength', typed && `is-${strength}`, className)}>
      <div class="e2ee-strength-bars" role="meter" aria-label={t('keys.strength.label')} aria-valuemin={0} aria-valuemax={4} aria-valuenow={typed ? strength : 0} aria-valuetext={label || t('keys.strength.empty')}>
        {[1, 2, 3, 4].map((bar) => (
          <span key={bar} class={cx('e2ee-strength-bar', typed && strength >= bar && 'is-lit')} />
        ))}
      </div>
      <p class="e2ee-strength-text" aria-live="polite">
        {typed ? label : t('keys.strength.tip')}
      </p>
    </div>
  );
}

export interface PassphraseFieldsProps {
  readonly passphrase: string;
  readonly again: string;
  readonly onPassphrase: (value: string) => void;
  readonly onAgain: (value: string) => void;
  /** After a first "Save": shows what's still wrong, even in an untouched field. */
  readonly tried: boolean;
  readonly label?: string;
}

/** Whether a new passphrase can be saved: long and varied enough, typed the same twice. */
export function passphraseReady(passphrase: string, again: string): boolean {
  return passphraseProblem(passphrase) === null && again === passphrase;
}

/** A new passphrase: the field, the strength meter, and the same again. */
export function PassphraseFields({ passphrase, again, onPassphrase, onAgain, tried, label }: PassphraseFieldsProps) {
  const problem = tried ? passphraseProblem(passphrase) : null;
  const differs = again !== passphrase && (again.length > 0 || tried);
  return (
    <>
      <TextField type="password" label={label ?? t('keys.unlock.passphraseLabel')} value={passphrase} onValue={onPassphrase} autoComplete="new-password" error={problem} />
      <StrengthMeter passphrase={passphrase} />
      <TextField type="password" label={t('keys.unlock.again')} value={again} onValue={onAgain} autoComplete="new-password" error={differs ? t('keys.unlock.differs') : null} />
    </>
  );
}
