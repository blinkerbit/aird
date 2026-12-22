// /keys/setup: turning end-to-end encryption on, in five steps (docs/e2ee-plan.md §3):
//   1. why, and what changes;
//   2. how to unlock: a passkey (recommended, where the browser can) or a passphrase;
//   3. the recovery kit: the 24 words, kept as a PDF, a print or a locked email;
//   4. one word from the kit, typed back;
//   5. done: the person's things start moving to end-to-end.
// Step 2's "Turn on" makes the keys (setUp), so from step 3 on the words are
// on screen only once: reloads are held and leaving asks first. With the
// admin's "require" switch on (?required=1, or the account says so) there is
// no "Not now". "Done" turns this screen (its tile, on a wide screen) into
// Profile → Security, and so does opening the guide once it's on: a finished
// guide never stays behind showing "already on". A managed account (./managed)
// reads the neutral lead and no "nobody can get it back" warning.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { e2eeErrorText } from '@kit/e2ee';
import { settle, type E2EELib } from '@kit/e2ee/lib';
import { navigate, t, useTile } from '@shell';
import { ConfirmWord, KeysFrame, KeysWarning, useLeaveGuard } from '../frame';
import { KitStep, type SavedHow } from '../kit';
import { useManaged } from '../managed';
import { UnlockChoice, type UnlockPick } from './unlock';

type Step = 'why' | 'unlock' | 'kit' | 'confirm' | 'done';
const ORDER: readonly Step[] = ['why', 'unlock', 'kit', 'confirm', 'done'];

export interface SetupGuideProps {
  readonly lib: E2EELib;
  readonly required: boolean;
}

/** Where a finished guide goes: Profile → Security, in place of the guide (no history entry back to it). */
export const AFTER_SETUP = '/profile/security';

export function SetupGuide({ lib, required }: SetupGuideProps) {
  const tile = useTile();
  const [step, setStep] = useState<Step>('why');
  const [words, setWords] = useState<readonly string[] | null>(null);
  const [saved, setSaved] = useState<ReadonlySet<SavedHow>>(new Set());
  const [prf, setPrf] = useState<boolean | null>(null);
  // Set before setUp() runs: the state turns 'on' while it does, and that is ours.
  const [mine, setMine] = useState(false);
  const at: readonly [number, number] = [ORDER.indexOf(step) + 1, ORDER.length];
  const state = lib.e2ee.state.value;
  const managed = useManaged(lib);
  useLeaveGuard(words !== null && (step === 'kit' || step === 'confirm'));

  useEffect(() => {
    settle(() => lib.passkeyPrfSupported()).then(setPrf, () => setPrf(false));
  }, [lib]);

  const turnOn = async (pick: UnlockPick) => {
    setMine(true);
    try {
      const made = await lib.setUp(pick.kind === 'passkey' ? { passkey: true } : { passphrase: pick.passphrase });
      setWords(made.words);
      setStep('kit');
    } catch (failure) {
      setMine(false);
      throw failure;
    }
  };

  const finish = () => navigate(AFTER_SETUP, { tile, replace: true });
  // Opened when it's already on (another tab, an old link, a tile kept from before): go to Security.
  const stale = !mine && !words && state === 'on';
  useEffect(() => {
    if (stale) finish();
  }, [stale]);
  if (stale) return null;
  // This device waits for approval: say so instead.
  if (!mine && !words && state !== 'off') return <AlreadyOn state={state} />;

  if (step === 'why') return <WhyStep step={at} required={required} managed={managed} onNext={() => setStep('unlock')} />;

  if (step === 'unlock' || !words) {
    return <UnlockChoice step={at} passkey={prf} onBack={() => setStep('why')} onPick={turnOn} errorText={e2eeErrorText} />;
  }

  if (step === 'kit') {
    return (
      <KeysFrame
        step={at}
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

  if (step === 'confirm') return <ConfirmWord step={at} words={words} onBack={() => setStep('kit')} onConfirmed={() => setStep('done')} />;

  return (
    <KeysFrame
      step={at}
      title={t('keys.setup.done.title')}
      lead={<p>{t('keys.setup.done.lead')}</p>}
      actions={
        <Button variant="primary" icon="check" onClick={finish}>
          {t('keys.done')}
        </Button>
      }
    >
      <KeysWarning tone="info">{t('keys.setup.done.keepOpen')}</KeysWarning>
      <p class="keys-hint">{t('keys.setup.done.progress')}</p>
    </KeysFrame>
  );
}

/** Step 1: why, and what changes. A managed account reads the neutral lead and no "nobody can get it back" warning. */
function WhyStep({ step, required, managed, onNext }: Readonly<{ step: readonly [number, number]; required: boolean; managed: boolean; onNext: () => void }>) {
  return (
    <KeysFrame
      step={step}
      title={t('keys.setup.why.title')}
      lead={<p>{t(managed ? 'keys.setup.why.leadManaged' : 'keys.setup.why.lead')}</p>}
      actions={
        <>
          {required ? null : (
            <Button variant="ghost" onClick={() => navigate('/profile/security')}>
              {t('keys.setup.notNow')}
            </Button>
          )}
          <Button variant="primary" iconRight="arrow-right" onClick={onNext}>
            {t('keys.next')}
          </Button>
        </>
      }
    >
      {required ? <KeysWarning tone="info">{t('keys.setup.why.required')}</KeysWarning> : null}
      <h2 class="keys-subtitle">{t('keys.setup.why.changesTitle')}</h2>
      <ul class="keys-list">
        <li>{t('keys.setup.why.devices')}</li>
        <li>{t('keys.setup.why.kit')}</li>
        <li>{t('keys.setup.why.shared')}</li>
        <li>{t('keys.setup.why.android')}</li>
      </ul>
      {managed ? null : <KeysWarning tone="danger">{t('keys.setup.why.noBackDoor')}</KeysWarning>}
    </KeysFrame>
  );
}

/** The guide opened while this device waits for approval (or can't open the keys yet). */
function AlreadyOn({ state }: Readonly<{ state: string }>) {
  const waiting = state === 'pending' || state === 'locked';
  return (
    <KeysFrame
      title={waiting ? t('keys.setup.waitingTitle') : t('keys.setup.onTitle')}
      lead={<p>{waiting ? t('keys.setup.waitingLead') : t('keys.setup.onLead')}</p>}
      actions={
        waiting ? (
          <Button variant="primary" icon="shield-check" onClick={() => navigate('/keys/approve')}>
            {t('keys.locked.approve')}
          </Button>
        ) : (
          <Button variant="primary" iconRight="arrow-right" onClick={() => navigate(AFTER_SETUP)}>
            {t('keys.setup.toSecurity')}
          </Button>
        )
      }
    />
  );
}
