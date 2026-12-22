// "Use my recovery kit": type or paste the 24 words (checked as they're typed:
// how many, which aren't kit words, and whether they fit together), or scan
// the QR code on the printed kit, or open the kit that was emailed locked
// with its code.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { e2eeErrorText } from '@kit/e2ee';
import type { E2EELib } from '@kit/e2ee/lib';
import { QrScanner } from '@kit/e2ee/scan';
import { checkWords, KIT_WORDS, type WordCheck } from '@kit/e2ee/words';
import { TextArea, TextField } from '@kit/field';
import { t } from '@shell';
import { KeysOutcome } from '../frame';

/** What the check says, in words, or null while there's nothing to say. */
export function wordsStatus(check: WordCheck | null): { text: string; tone: 'muted' | 'error' | 'done' } | null {
  if (!check || !check.words.length) return null;
  if (check.unknown.length) {
    const word = check.words[check.unknown[0] ?? 0] ?? '';
    return { text: t('keys.kitWords.unknown', { word, n: (check.unknown[0] ?? 0) + 1 }), tone: 'error' };
  }
  if (check.words.length > KIT_WORDS) return { text: t('keys.kitWords.tooMany', { count: check.words.length }), tone: 'error' };
  if (!check.complete) return { text: t('keys.kitWords.count', { count: check.words.length, of: KIT_WORDS }), tone: 'muted' };
  if (!check.valid) return { text: t('keys.kitWords.noFit'), tone: 'error' };
  return { text: t('keys.kitWords.ok'), tone: 'done' };
}

export function KitWordsForm({ lib }: Readonly<{ lib: E2EELib }>) {
  const [text, setText] = useState('');
  const [check, setCheck] = useState<WordCheck | null>(null);
  const [scanning, setScanning] = useState(false);
  const [emailed, setEmailed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    checkWords(text, KIT_WORDS).then(
      (found) => {
        if (live) setCheck(found);
      },
      () => {
        if (live) setCheck(null);
      },
    );
    return () => {
      live = false;
    };
  }, [text]);

  const status = wordsStatus(check);
  const unlock = async () => {
    setError(null);
    try {
      await lib.unlockWithKit(check?.words.join(' ') ?? text);
    } catch (failure) {
      setError(e2eeErrorText(failure));
      throw failure;
    }
  };

  return (
    <div class="keys-way">
      <TextArea
        label={t('keys.kitWords.label')}
        hint={t('keys.kitWords.hint')}
        value={text}
        onValue={(value) => {
          setText(value);
          setError(null);
        }}
        rows={4}
        autoComplete="off"
        autoCapitalize="none"
        spellcheck={false}
        class="keys-words-input"
      />
      {status ? (
        <p class={`keys-words-status is-${status.tone}`} aria-live="polite">
          {status.text}
        </p>
      ) : null}
      <div class="keys-row-actions keys-row-actions-start">
        <Button variant="ghost" size="sm" icon="camera" aria-expanded={scanning} onClick={() => setScanning(!scanning)}>
          {scanning ? t('keys.kitWords.stopScan') : t('keys.kitWords.scan')}
        </Button>
        <Button variant="ghost" size="sm" icon="mail" aria-expanded={emailed} onClick={() => setEmailed(!emailed)}>
          {t('keys.kitWords.emailed')}
        </Button>
      </div>
      {scanning ? (
        <QrScanner
          hint={t('keys.kitWords.scanHint')}
          onCode={(code) => {
            setScanning(false);
            setText(code);
          }}
        />
      ) : null}
      {emailed ? (
        <EmailedKit
          open={(blob, code) => lib.openKitBlob(blob, code)}
          onWords={(words) => {
            setEmailed(false);
            setText(words.join(' '));
          }}
        />
      ) : null}
      <div class="keys-row-actions">
        <Button variant="primary" icon="lock-open" onClick={unlock} onError={() => undefined} disabled={!check?.valid}>
          {t('keys.approve.unlock')}
        </Button>
      </div>
      <KeysOutcome error={error} />
    </div>
  );
}

/** The kit from the email: paste what it holds, type the code that was on screen. */
function EmailedKit({ open, onWords }: Readonly<{ open: (blob: string, code: string) => Promise<string[]>; onWords: (words: string[]) => void }>) {
  const [blob, setBlob] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const unlock = async () => {
    setError(null);
    try {
      onWords(await open(blob.trim(), code.replaceAll(/[\s-]/g, '').toUpperCase()));
    } catch (failure) {
      setError(e2eeErrorText(failure));
      throw failure;
    }
  };
  return (
    <div class="keys-emailed">
      <TextArea label={t('keys.kitWords.blobLabel')} hint={t('keys.kitWords.blobHint')} value={blob} onValue={setBlob} rows={3} spellcheck={false} />
      <TextField label={t('keys.kitWords.codeLabel')} value={code} onValue={setCode} autoComplete="off" autoCapitalize="characters" spellcheck={false} maxLength={16} />
      <div class="keys-row-actions">
        <Button variant="secondary" icon="lock-open" onClick={unlock} onError={() => undefined} disabled={!blob.trim() || code.replaceAll(/[\s-]/g, '').length < 10}>
          {t('keys.kitWords.openEmailed')}
        </Button>
      </div>
      <KeysOutcome error={error} />
    </div>
  );
}
