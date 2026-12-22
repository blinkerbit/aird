// "Lost everything? Start over": for someone with no approved device left,
// no passphrase or passkey that works, and no recovery kit. New keys are made
// on this device; everything encrypted before stays locked for good. Nobody
// can undo that, not even the admin, so it waits for RESET to be typed.
// Managed accounts never get here (ApprovePage hides it, and the server
// refuses it with 409 `managed`, which reads calmly if it's hit anyway); the
// "Ask the admin? They can't help" line is left out for them.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { e2eeErrorCode, e2eeErrorText } from '@kit/e2ee';
import { returnAfterSignIn } from '@kit/e2ee/return';
import { Dialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { useBreakpoint } from '@kit/layout/breakpoint';
import { signOut, t } from '@shell';
import { KeysOutcome, KeysWarning } from '../frame';
import { refusalCode, useManaged } from '../managed';

export const RESET_WORD = 'RESET';

export interface StartOverDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** Makes the new keys; the page then shows the new kit. */
  readonly onReset: () => Promise<void>;
}

export function StartOverDialog({ open, onClose, onReset }: StartOverDialogProps) {
  const phone = useBreakpoint() === 'phone';
  const managed = useManaged();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The server allows a reset only soon after signing in.
  const [stale, setStale] = useState(false);
  const ready = typed.trim() === RESET_WORD;
  const close = () => {
    setTyped('');
    setError(null);
    setStale(false);
    onClose();
  };
  const reset = async () => {
    setError(null);
    try {
      await onReset();
      setTyped('');
    } catch (failure) {
      if (e2eeErrorCode(failure) === 'fresh_sign_in') setStale(true);
      else if (refusalCode(failure) === 'managed') setError(t('keys.error.managed'));
      else setError(e2eeErrorText(failure));
      throw failure;
    }
  };
  const signInAgain = () => {
    returnAfterSignIn('/keys/approve');
    return signOut();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title={t('keys.reset.title')}
      size="sm"
      variant={phone ? 'sheet' : 'dialog'}
      dismissable={!typed}
      initialFocus="input"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('keys.cancel')}
          </Button>
          {stale ? (
            <Button variant="primary" icon="log-in" onClick={signInAgain}>
              {t('keys.reset.signInAgain')}
            </Button>
          ) : (
            <Button variant="danger" icon="refresh" onClick={reset} onError={() => undefined} disabled={!ready}>
              {t('keys.reset.confirm')}
            </Button>
          )}
        </>
      }
    >
      <div class="keys-reset">
        <KeysWarning tone="danger">{t('keys.reset.lose')}</KeysWarning>
        <p>{t('keys.reset.tryFirst')}</p>
        {managed ? null : (
          <p class="keys-hint">
            <strong>{t('keys.reset.adminTitle')}</strong> {t('keys.reset.adminBody')}
          </p>
        )}
        <form
          onSubmit={(event) => {
            event.preventDefault();
          }}
        >
          <TextField
            label={t('keys.reset.typeLabel', { word: RESET_WORD })}
            value={typed}
            onValue={(value) => {
              setTyped(value);
              setError(null);
            }}
            autoComplete="off"
            autoCapitalize="characters"
            spellcheck={false}
          />
        </form>
        <KeysOutcome error={error} />
        {stale ? (
          <KeysWarning tone="info">
            {t('keys.error.fresh_sign_in')}. {t('keys.reset.signInHint')}
          </KeysWarning>
        ) : null}
      </div>
    </Dialog>
  );
}
