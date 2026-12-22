// Step 2 of the setup guide: how the person will unlock their keys on a new
// device without another device at hand. A passkey where the browser can
// (WebAuthn PRF): nothing to remember. Otherwise, or by choice, a passphrase
// of at least 10 characters, with a strength meter.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { PassphraseFields, passphraseReady } from '@kit/e2ee/strength';
import { RadioGroup } from '@kit/field';
import { Skeleton } from '@kit/states';
import { t } from '@shell';
import { KeysFrame, KeysOutcome } from '../frame';

export type UnlockPick = { readonly kind: 'passkey' } | { readonly kind: 'passphrase'; readonly passphrase: string };

export interface UnlockChoiceProps {
  readonly step: readonly [number, number];
  /** Whether the browser can use a passkey for this; null while checking. */
  readonly passkey: boolean | null;
  readonly onBack: () => void;
  /** Makes the keys; a failure stays on this step with its words. */
  readonly onPick: (pick: UnlockPick) => Promise<void>;
  readonly errorText: (error: unknown) => string;
}

export function UnlockChoice({ step, passkey, onBack, onPick, errorText }: UnlockChoiceProps) {
  const [chosen, setChosen] = useState<'passkey' | 'passphrase' | null>(null);
  const kind = chosen ?? (passkey ? 'passkey' : 'passphrase');
  const [passphrase, setPassphrase] = useState('');
  const [again, setAgain] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const turnOn = async () => {
    setTried(true);
    setError(null);
    if (kind === 'passphrase' && !passphraseReady(passphrase, again)) throw new Error('passphrase not ready');
    setBusy(true);
    try {
      await onPick(kind === 'passkey' ? { kind } : { kind, passphrase });
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    } finally {
      setBusy(false);
    }
  };

  let body;
  if (passkey === null) body = <Skeleton lines={3} />;
  else {
    body = (
      <>
        <RadioGroup
          label={t('keys.unlock.choose')}
          value={kind}
          onChange={(value) => {
            setChosen(value);
            setError(null);
          }}
          options={[
            ...(passkey ? [{ value: 'passkey' as const, label: t('keys.unlock.passkey'), description: t('keys.unlock.passkeyHint') }] : []),
            { value: 'passphrase' as const, label: t('keys.unlock.passphrase'), description: t('keys.unlock.passphraseHint') },
          ]}
        />
        {passkey ? null : <p class="keys-hint">{t('keys.unlock.noPasskey')}</p>}
        {kind === 'passphrase' ? (
          <form
            class="keys-form"
            onSubmit={(event) => {
              event.preventDefault();
            }}
          >
            <PassphraseFields passphrase={passphrase} again={again} onPassphrase={setPassphrase} onAgain={setAgain} tried={tried} />
          </form>
        ) : null}
        {busy ? (
          <p class="keys-hint" role="status">
            {t('keys.unlock.making')}
          </p>
        ) : null}
        <KeysOutcome error={error} />
      </>
    );
  }

  return (
    <KeysFrame
      step={step}
      title={t('keys.unlock.title')}
      lead={<p>{t('keys.unlock.lead')}</p>}
      actions={
        <>
          <Button variant="ghost" icon="arrow-left" onClick={onBack} disabled={busy}>
            {t('keys.back')}
          </Button>
          <Button variant="primary" icon="lock" onClick={turnOn} onError={() => undefined} disabled={passkey === null}>
            {t('keys.unlock.turnOn')}
          </Button>
        </>
      }
    >
      {body}
    </KeysFrame>
  );
}
