// /keys/approve: this device is signed in but has no keys yet. It shows a QR
// code and six words for a device the person already uses (Profile →
// Security → Approve a device), and three ways to approve it here: the
// passkey, the passphrase, or the recovery kit. It turns to "approved" the
// moment lib/e2ee's state becomes 'on', whichever way that happened.
// "Later" leaves it: encrypted things then show "This needs your keys".
// For someone who lost everything there is "Start over" (resetAccount),
// behind typing RESET, and then a new recovery kit; not for a managed account
// (./managed), whose admin approves a new device instead.
// A device that was just removed (from another device, or by signing out)
// first says so (lib/e2ee's e2ee.removed: its keys are gone from this
// browser), and asks for no new approval until the person chooses to set it
// up again.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { e2eeErrorText } from '@kit/e2ee';
import { settle, type E2EELib } from '@kit/e2ee/lib';
import { QrCode } from '@kit/e2ee/qr';
import { DeviceWords } from '@kit/e2ee/word-grid';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Skeleton } from '@kit/states';
import type { RemovedHow } from '@lib/e2ee';
import { navigate, t } from '@shell';
import { ConfirmWord, KeysFrame, KeysOutcome, KeysWarning, useLeaveGuard } from '../frame';
import { KitStep, type SavedHow } from '../kit';
import { personalUnlocks, useManaged } from '../managed';
import { KitWordsForm } from './kit-words';
import { StartOverDialog } from './start-over';

type Way = 'passkey' | 'passphrase' | 'kit';

/** Which ways this account has: a passkey or passphrase only if one was set up (the kit always). */
export function waysFor(lib: E2EELib, prf: boolean): Way[] {
  const unlocks = personalUnlocks(lib.e2ee.me.value?.unlocks);
  const has = (kind: string) => !unlocks || unlocks.some((unlock) => unlock.kind === kind);
  const ways: Way[] = [];
  if (prf && has('passkey')) ways.push('passkey');
  if (has('passphrase')) ways.push('passphrase');
  ways.push('kit');
  return ways;
}

function leave(): void {
  if (globalThis.history.length > 1) globalThis.history.back();
  else navigate('/');
}

type ResetStep = 'kit' | 'confirm' | 'done';

function wayIcon(item: Way): string {
  if (item === 'kit') return 'file-text';
  return item === 'passkey' ? 'fingerprint' : 'key-round';
}

export function ApprovePage({ lib }: Readonly<{ lib: E2EELib }>) {
  const state = lib.e2ee.state.value;
  const removed = lib.e2ee.removed.value;
  const [code, setCode] = useState<{ qr: string; words: string[] } | null>(null);
  const [codeFailed, setCodeFailed] = useState<string | null>(null);
  const [prf, setPrf] = useState(false);
  const [way, setWay] = useState<Way | null>(null);
  const [startOver, setStartOver] = useState(false);
  const [reset, setReset] = useState<{ words: string[]; step: ResetStep } | null>(null);
  const waiting = state === 'pending' || state === 'locked';
  const managed = useManaged(lib);
  useLeaveGuard(reset !== null && reset.step !== 'done');

  useEffect(() => {
    settle(() => lib.passkeyPrfSupported()).then(setPrf, () => setPrf(false));
  }, [lib]);

  useEffect(() => {
    if (!waiting || code || removed) return;
    settle(() => lib.requestApproval()).then(
      (made) => {
        setCode(made);
        setCodeFailed(null);
      },
      (failure: unknown) => setCodeFailed(e2eeErrorText(failure)),
    );
  }, [waiting, removed]);

  if (reset) return <ResetFlow reset={reset} onStep={(step) => setReset({ ...reset, step })} />;

  if (removed && waiting) return <Removed how={removed.how} onAgain={() => lib.forgetRemoved()} />;

  if (state === 'on') {
    return (
      <KeysFrame
        title={t('keys.approve.doneTitle')}
        lead={<p>{t('keys.approve.doneLead')}</p>}
        actions={
          <Button variant="primary" icon="check" onClick={leave}>
            {t('keys.continue')}
          </Button>
        }
      >
        <p class="keys-success" role="status">
          <Icon name="circle-check" size={40} />
        </p>
      </KeysFrame>
    );
  }

  if (state === 'off') {
    return (
      <KeysFrame
        title={t('keys.approve.offTitle')}
        lead={<p>{t('keys.approve.offLead')}</p>}
        actions={
          <Button variant="primary" icon="lock" onClick={() => navigate('/keys/setup')}>
            {t('keys.approve.turnOn')}
          </Button>
        }
      />
    );
  }

  const ways = waysFor(lib, prf);
  return (
    <KeysFrame
      title={t('keys.approve.title')}
      lead={<p>{t('keys.approve.lead')}</p>}
      actions={
        <Button variant="ghost" onClick={leave}>
          {t('keys.approve.later')}
        </Button>
      }
    >
      <section class="keys-approve-code" aria-label={t('keys.approve.codeTitle')}>
        <h2 class="keys-subtitle">{t('keys.approve.codeTitle')}</h2>
        <p class="keys-hint">{t('keys.approve.codeHint')}</p>
        {code ? (
          <div class="keys-approve-qr">
            <QrCode text={code.qr} label={t('keys.approve.qrLabel')} />
            <DeviceWords words={code.words} />
            <p class="keys-hint keys-waiting" role="status">
              <span class="loading loading-dots loading-xs" aria-hidden="true" />
              {t('keys.approve.waiting')}
            </p>
          </div>
        ) : null}
        {!code && !codeFailed ? <Skeleton lines={3} /> : null}
        <KeysOutcome error={codeFailed} />
      </section>

      <section class="keys-approve-self" aria-label={t('keys.approve.selfTitle')}>
        <h2 class="keys-subtitle">{t('keys.approve.selfTitle')}</h2>
        <div class="keys-ways" role="group" aria-label={t('keys.approve.selfTitle')}>
          {ways.map((item) => (
            <Button
              key={item}
              variant={way === item ? 'soft' : 'secondary'}
              icon={wayIcon(item)}
              aria-pressed={way === item}
              onClick={() => setWay(way === item ? null : item)}
            >
              {t(`keys.approve.use.${item}`)}
            </Button>
          ))}
        </div>
        {way === 'passkey' ? <PasskeyWay lib={lib} /> : null}
        {way === 'passphrase' ? <PassphraseWay lib={lib} /> : null}
        {way === 'kit' ? <KitWordsForm lib={lib} /> : null}
      </section>

      {managed ? null : (
        <>
          <p class="keys-help">
            <span>{t('keys.approve.lost')}</span>{' '}
            <button type="button" class="link keys-link" onClick={() => setStartOver(true)}>
              {t('keys.approve.startOver')}
            </button>
          </p>
          <StartOverDialog
            open={startOver}
            onClose={() => setStartOver(false)}
            onReset={async () => {
              const made = await lib.resetAccount();
              setStartOver(false);
              setReset({ words: made.words, step: 'kit' });
            }}
          />
        </>
      )}
    </KeysFrame>
  );
}

/** "This device was removed from your account": what happened, and setting it up again as a new device. */
function Removed({ how, onAgain }: Readonly<{ how: RemovedHow; onAgain: () => void }>) {
  return (
    <KeysFrame
      title={t('keys.removed.title')}
      lead={<p>{t(how === 'here' ? 'keys.removed.leadHere' : 'keys.removed.leadElsewhere')}</p>}
      actions={
        <>
          <Button variant="ghost" onClick={leave}>
            {t('keys.approve.later')}
          </Button>
          <Button variant="primary" icon="refresh" onClick={onAgain}>
            {t('keys.removed.again')}
          </Button>
        </>
      }
    >
      <KeysWarning tone="info">{t('keys.removed.safe')}</KeysWarning>
      <p class="keys-hint">{t('keys.removed.againHint')}</p>
    </KeysFrame>
  );
}

function PasskeyWay({ lib }: Readonly<{ lib: E2EELib }>) {
  const [error, setError] = useState<string | null>(null);
  return (
    <div class="keys-way">
      <p class="keys-hint">{t('keys.approve.passkeyHint')}</p>
      <Button
        variant="primary"
        icon="fingerprint"
        onClick={async () => {
          setError(null);
          try {
            await lib.unlockWithPasskey();
          } catch (failure) {
            setError(e2eeErrorText(failure));
            throw failure;
          }
        }}
        onError={() => undefined}
      >
        {t('keys.approve.usePasskey')}
      </Button>
      <KeysOutcome error={error} />
    </div>
  );
}

function PassphraseWay({ lib }: Readonly<{ lib: E2EELib }>) {
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState<string | null>(null);
  const unlock = async () => {
    setError(null);
    try {
      await lib.unlockWithPassphrase(passphrase);
    } catch (failure) {
      setError(e2eeErrorText(failure));
      throw failure;
    }
  };
  return (
    <form
      class="keys-way keys-form"
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      <TextField
        type="password"
        label={t('keys.approve.passphraseLabel')}
        value={passphrase}
        onValue={(value) => {
          setPassphrase(value);
          setError(null);
        }}
        autoComplete="current-password"
        hint={t('keys.approve.passphraseSlow')}
      />
      <div class="keys-row-actions">
        <Button variant="primary" icon="lock-open" onClick={unlock} onError={() => undefined} disabled={!passphrase}>
          {t('keys.approve.unlock')}
        </Button>
      </div>
      <KeysOutcome error={error} />
    </form>
  );
}

/** After "Start over": the new kit, one word typed back, done. */
function ResetFlow({ reset, onStep }: Readonly<{ reset: { words: string[]; step: 'kit' | 'confirm' | 'done' }; onStep: (step: 'kit' | 'confirm' | 'done') => void }>) {
  const [saved, setSaved] = useState<ReadonlySet<SavedHow>>(new Set());
  if (reset.step === 'confirm') return <ConfirmWord step={[2, 3]} words={reset.words} onBack={() => onStep('kit')} onConfirmed={() => onStep('done')} />;
  if (reset.step === 'done') {
    return (
      <KeysFrame
        step={[3, 3]}
        title={t('keys.reset.doneTitle')}
        lead={<p>{t('keys.reset.doneLead')}</p>}
        actions={
          <Button variant="primary" icon="check" onClick={() => navigate('/profile/security')}>
            {t('keys.done')}
          </Button>
        }
      />
    );
  }
  return (
    <KeysFrame
      step={[1, 3]}
      title={t('keys.kit.title')}
      lead={<p>{t('keys.kit.lead')}</p>}
      actions={
        <>
          {saved.size ? null : <span class="keys-hint keys-actions-note">{t('keys.kit.saveFirst')}</span>}
          <Button variant="primary" iconRight="arrow-right" disabled={!saved.size} onClick={() => onStep('confirm')}>
            {t('keys.next')}
          </Button>
        </>
      }
    >
      <KeysWarning tone="info">{t('keys.reset.newKit')}</KeysWarning>
      <KitStep words={reset.words} onSaved={(how) => setSaved((was) => new Set([...was, how]))} />
    </KeysFrame>
  );
}
