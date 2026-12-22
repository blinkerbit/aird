// Words shown to be written down: the recovery kit's 24 in a numbered grid
// (1–12 down the first column, 13–24 down the second, as on the printed kit;
// the list itself stays in order for screen readers), and a new device's
// six-word code in one row.
import { t } from '@lib/i18n';
import { cx } from '../cx';

export function WordGrid({ words, label, class: className }: Readonly<{ words: readonly string[]; label?: string; class?: string }>) {
  const rows = Math.ceil(words.length / 2);
  return (
    <ol class={cx('e2ee-words', className)} aria-label={label ?? t('keys.words.label')} style={{ '--e2ee-word-rows': String(rows) }}>
      {words.map((word, at) => (
        <li key={at} class="e2ee-word">
          <span class="e2ee-word-number" aria-hidden="true">
            {at + 1}
          </span>
          <span class="e2ee-word-text">{word}</span>
        </li>
      ))}
    </ol>
  );
}

/** The six words a new device shows, to type on a device you already use. */
export function DeviceWords({ words, class: className }: Readonly<{ words: readonly string[]; class?: string }>) {
  return (
    <p class={cx('e2ee-device-words', className)} aria-label={t('keys.words.deviceLabel', { words: words.join(' ') })}>
      {words.map((word, at) => (
        <span key={at} class="e2ee-device-word" aria-hidden="true">
          {word}
        </span>
      ))}
    </p>
  );
}
