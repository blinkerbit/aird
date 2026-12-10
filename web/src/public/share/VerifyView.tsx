// "Enter the access code": the person who shared the link sent a code with it.
// A code that worked is kept for this tab (sessionStorage share_token_<sid>),
// so when the server's hour-long cookie runs out the page lets you straight
// back in.
import { useEffect, useState } from 'preact/hooks';
import { isEngineError } from '@engine/guest';
import { Button } from '@kit/button';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { t } from '@lib/i18n';
import { readRaw, writeRaw } from '@lib/storage';
import { sharePath, verifyCode } from './api';

/** The code that last opened `sid` in this tab. */
export const codeKey = (sid: string): string => `share_token_${sid}`;

export function problemText(error: unknown): string {
  if (isEngineError(error)) {
    if (error.status === 403) return t('public-share.verify.wrong');
    if (error.status === 429) return t('public-share.verify.tooMany');
    if (error.status === 404) return t('public-share.verify.gone');
    if (error.status === 400) return t('public-share.verify.bad');
  }
  return t('public-share.verify.failed');
}

export interface VerifyProps {
  readonly sid: string;
  /** Where to go once the code worked (the list). */
  readonly go?: (path: string) => void;
}

const goTo = (path: string) => globalThis.location.replace(path);

export function VerifyView({ sid, go = goTo }: Readonly<VerifyProps>) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(() => Boolean(readRaw(codeKey(sid), 'session')));

  // A code this tab used before: try it again first.
  useEffect(() => {
    const kept = readRaw(codeKey(sid), 'session');
    if (!kept) return;
    verifyCode(sid, kept).then(
      () => go(sharePath(sid)),
      () => {
        writeRaw(codeKey(sid), null, 'session');
        setRetrying(false);
      },
    );
  }, [sid]);

  const submit = async () => {
    const value = code.trim();
    if (!value) {
      setError(t('public-share.verify.empty'));
      return;
    }
    setError(null);
    try {
      await verifyCode(sid, value);
    } catch (failure) {
      setError(problemText(failure));
      throw failure;
    }
    writeRaw(codeKey(sid), value, 'session');
    go(sharePath(sid));
  };

  if (retrying) {
    return (
      <div class="share-guest-center">
        <Spinner label={t('public-share.verify.opening')} />
      </div>
    );
  }
  return (
    <form
      class="share-guest-card share-guest-verify"
      // Enter in the field clicks the Open button, which checks the code (and shows it working).
      onSubmit={(event) => event.preventDefault()}
    >
      <Icon name="key" size={32} />
      <h1 class="share-guest-title">{t('public-share.verify.title')}</h1>
      <p class="share-muted">{t('public-share.verify.body')}</p>
      <TextField
        label={t('public-share.verify.label')}
        value={code}
        onValue={(value) => {
          setCode(value);
          setError(null);
        }}
        error={error}
        autoComplete="off"
        autoCapitalize="off"
        spellcheck={false}
        autoFocus
      />
      <Button type="submit" variant="primary" block onClick={submit}>
        {t('public-share.verify.open')}
      </Button>
    </form>
  );
}
