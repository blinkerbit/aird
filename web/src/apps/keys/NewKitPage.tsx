// /keys/kit: "Make a new recovery kit" from Profile → Security. The old kit
// stops working once the new one is made (lib/e2ee replaces the `recovery`
// unlock), so the new words are shown once, saved, and one is typed back.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { e2eeErrorText } from '@kit/e2ee';
import type { E2EELib } from '@kit/e2ee/lib';
import { navigate, t } from '@shell';
import { ConfirmWord, KeysFrame, KeysOutcome, KeysWarning, useLeaveGuard } from './frame';
import { KitStep, type SavedHow } from './kit';

type Step = 'intro' | 'kit' | 'confirm' | 'done';

export function NewKitPage({ lib }: Readonly<{ lib: E2EELib }>) {
  const [step, setStep] = useState<Step>('intro');
  const [words, setWords] = useState<readonly string[] | null>(null);
  const [saved, setSaved] = useState<ReadonlySet<SavedHow>>(new Set());
  const [error, setError] = useState<string | null>(null);
  useLeaveGuard(words !== null && (step === 'kit' || step === 'confirm'));
  const ready = lib.e2ee.state.value === 'on';

  if (step === 'intro' || !words) {
    const note = ready ? null : <KeysWarning tone="info">{t('keys.newKit.needsKeys')}</KeysWarning>;
    return (
      <KeysFrame
        step={[1, 4]}
        title={t('keys.newKit.title')}
        lead={<p>{t('keys.newKit.lead')}</p>}
        actions={
          <>
            <Button variant="ghost" onClick={() => navigate('/profile/security')}>
              {t('keys.cancel')}
            </Button>
            <Button
              variant="primary"
              icon="refresh"
              disabled={!ready}
              onError={() => undefined}
              onClick={async () => {
                setError(null);
                try {
                  const made = await lib.newRecoveryKit();
                  setWords(made.words);
                  setStep('kit');
                } catch (failure) {
                  setError(e2eeErrorText(failure));
                  throw failure;
                }
              }}
            >
              {t('keys.newKit.make')}
            </Button>
          </>
        }
      >
        <KeysWarning>{t('keys.newKit.oldStops')}</KeysWarning>
        {note}
        <KeysOutcome error={error} />
      </KeysFrame>
    );
  }

  if (step === 'kit') {
    return (
      <KeysFrame
        step={[2, 4]}
        title={t('keys.kit.title')}
        lead={<p>{t('keys.kit.lead')}</p>}
        actions={
          <>
            {saved.size ? null : <span class="keys-hint keys-actions-note">{t('keys.kit.saveFirst')}</span>}
            <Button variant="primary" iconRight="arrow-right" disabled={!saved.size} onClick={() => setStep('confirm')}>
              {t('keys.next')}
            </Button>
          </>
        }
      >
        <KitStep words={words} onSaved={(how) => setSaved((was) => new Set([...was, how]))} />
      </KeysFrame>
    );
  }

  if (step === 'confirm') return <ConfirmWord step={[3, 4]} words={words} onBack={() => setStep('kit')} onConfirmed={() => setStep('done')} />;

  return (
    <KeysFrame
      step={[4, 4]}
      title={t('keys.newKit.doneTitle')}
      lead={<p>{t('keys.newKit.doneLead')}</p>}
      actions={
        <Button variant="primary" icon="check" onClick={() => navigate('/profile/security')}>
          {t('keys.done')}
        </Button>
      }
    />
  );
}
