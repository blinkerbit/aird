// Two-step sign-in: an authenticator app (Google or Microsoft Authenticator,
// or any other) gives a 6-digit code after the password. The card shows
// whether it's on, the apps and the backup codes left; "Turn on" walks the
// person through it: get an app, confirm it's you, scan the code, type the
// app's first code, save the backup codes. The server runs Authentik's own
// setup (aird/core/two_step.py), so nothing secret is kept in Aird.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog, Dialog, openDialog } from '@kit/dialog';
import { Check, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import {
  cancelTwoStep,
  loadTwoStep,
  newBackupCodes,
  removeTwoStepApp,
  startTwoStep,
  verifyTwoStep,
  type AuthenticatorChoice,
  type TwoStepApp,
  type TwoStepSetup,
  type TwoStepState,
} from '../api';
import type { QrShape } from '../qr';
import { refreshOverview } from '../state';
import { agoText, copyText, dateText, Outcome, problem } from './common';

type Platform = 'android' | 'ios' | 'desktop';

export function platform(agent = navigator.userAgent, touch = navigator.maxTouchPoints): Platform {
  if (/Android/i.test(agent)) return 'android';
  if (/iPhone|iPad|iPod/i.test(agent) || (/Macintosh/i.test(agent) && touch > 1)) return 'ios';
  return 'desktop';
}

interface Store {
  readonly android: string;
  readonly ios: string;
}

/** The two apps people are pointed to, with their store pages. */
export const STORES: Readonly<Record<Exclude<AuthenticatorChoice, 'other'>, Store>> = {
  google: {
    android: 'https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2',
    ios: 'https://apps.apple.com/app/google-authenticator/id388497605',
  },
  microsoft: {
    android: 'https://play.google.com/store/apps/details?id=com.azure.authenticator',
    ios: 'https://apps.apple.com/app/microsoft-authenticator/id983156458',
  },
};

const APP_LABEL: Record<AuthenticatorChoice, `profile.${string}`> = {
  google: 'profile.twoStep.app.google',
  microsoft: 'profile.twoStep.app.microsoft',
  other: 'profile.twoStep.app.otherShort',
};

// ---------------------------------------------------------------------------
// The card

export function TwoStepGroup() {
  const [state, setState] = useState<TwoStepState | null>(null);
  const [failed, setFailed] = useState(false);

  const load = () => {
    setFailed(false);
    loadTwoStep().then(setState, () => setFailed(true));
  };
  useEffect(load, []);

  const changed = (next: TwoStepState) => {
    setState(next);
    markSaved();
    void refreshOverview();
  };

  const turnOn = async () => {
    if (!state) return;
    const next = await openSetup(state);
    if (next) changed(next);
  };

  const remove = async (app: TwoStepApp) => {
    if (!state) return;
    const last = state.apps.length === 1;
    const ok = await confirmDialog({
      title: t('profile.twoStep.removeTitle', { name: app.name }),
      body: last ? t('profile.twoStep.removeLast') : t('profile.twoStep.removeOther'),
      confirmLabel: t('profile.twoStep.remove'),
      danger: true,
    });
    if (!ok) return;
    const next = await askItsYou(state.confirmWith, (secret) => removeTwoStepApp(app.id, secret));
    if (!next) return;
    changed(next);
    toast({ message: next.on ? t('profile.twoStep.removed') : t('profile.twoStep.turnedOff'), tone: 'success' });
  };

  const freshCodes = async () => {
    if (!state) return;
    const ok = await confirmDialog({
      title: t('profile.twoStep.newCodesTitle'),
      body: t('profile.twoStep.newCodesBody'),
      confirmLabel: t('profile.twoStep.newCodes'),
    });
    if (!ok) return;
    const made = await askItsYou(state.confirmWith, newBackupCodes);
    if (!made) return;
    changed(made.state);
    await openDialog<boolean>((slot) => (
      <Dialog open={slot.open} onClose={() => slot.done(true)} onClosed={slot.closed} title={t('profile.twoStep.codes.title')} size="sm" dismissable={false}>
        <BackupCodes codes={made.codes} onDone={() => slot.done(true)} />
      </Dialog>
    ));
  };

  if (failed) {
    return (
      <SettingsGroup title={t('profile.twoStep.title')}>
        <div class="settings-row">
          <Outcome error={t('profile.twoStep.loadFailed')} />
          <Button size="sm" variant="ghost" icon="refresh" onClick={load}>
            {t('profile.twoStep.retry')}
          </Button>
        </div>
      </SettingsGroup>
    );
  }
  if (!state) {
    return (
      <SettingsGroup title={t('profile.twoStep.title')}>
        <Skeleton lines={2} />
      </SettingsGroup>
    );
  }
  if (!state.available) return null;

  return (
    <SettingsGroup
      title={t('profile.twoStep.title')}
      hint={t('profile.twoStep.hint')}
      actions={
        state.on ? (
          <Button size="sm" variant="soft" icon="plus" onClick={turnOn} onError={() => undefined}>
            {t('profile.twoStep.addAnother')}
          </Button>
        ) : undefined
      }
    >
      <div class={`settings-row two-step-status ${state.on ? 'is-on' : 'is-off'}`}>
        <span class="two-step-badge">
          <Icon name={state.on ? 'shield' : 'shield-alert'} size={20} />
        </span>
        <div class="two-step-status-text">
          <strong>{state.on ? t('profile.twoStep.isOn') : t('profile.twoStep.isOff')}</strong>
          <span class="settings-item-sub">{state.on ? t('profile.twoStep.onBody') : t('profile.twoStep.offBody')}</span>
        </div>
        {state.on ? null : (
          <Button variant="primary" icon="shield" onClick={turnOn} onError={() => undefined}>
            {t('profile.twoStep.turnOn')}
          </Button>
        )}
      </div>
      {state.on ? (
        <ul class="settings-list">
          {state.apps.map((app) => (
            <li key={app.id} class="settings-item">
              <Icon name="smartphone" size={20} />
              <div class="settings-item-main">
                <span>{app.name}</span>
                <span class="settings-item-sub">
                  {t('profile.twoStep.added', { date: dateText(app.createdAt) })}
                  {app.lastUsedAt ? ` · ${t('profile.twoStep.lastUsed', { when: agoText(app.lastUsedAt) })}` : ''}
                </span>
              </div>
              <Button size="sm" variant="ghost" icon="trash" onClick={() => remove(app)} onError={(failure) => toast({ message: problem(failure), tone: 'error' })}>
                {t('profile.twoStep.remove')}
              </Button>
            </li>
          ))}
          <li class="settings-item">
            <Icon name="key-round" size={20} />
            <div class="settings-item-main">
              <span>{t('profile.twoStep.backup')}</span>
              <span class={state.backupCodes ? 'settings-item-sub' : 'settings-item-sub settings-warning'}>
                {state.backupCodes ? t('profile.twoStep.backupLeft', { count: state.backupCodes }) : t('profile.twoStep.backupNone')}
              </span>
            </div>
            <Button size="sm" variant="ghost" icon="refresh" onClick={freshCodes} onError={(failure) => toast({ message: problem(failure), tone: 'error' })}>
              {t('profile.twoStep.newCodes')}
            </Button>
          </li>
        </ul>
      ) : null}
    </SettingsGroup>
  );
}

// ---------------------------------------------------------------------------
// "Is it you?": the password, or the authenticator code once two-step is on

/** Ask for the password (or code) and run `work` with it; null when cancelled. Wrong answers are shown in the dialog. */
export function askItsYou<T>(confirmWith: TwoStepState['confirmWith'], work: (secret: string) => Promise<T>): Promise<T | null> {
  return openDialog<T>((slot) => (
    <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title={t('profile.confirm.title')} size="sm">
      <ItsYouForm confirmWith={confirmWith} work={work} onDone={(value) => slot.done(value)} onCancel={() => slot.done(null)} />
    </Dialog>
  ));
}

function ItsYouForm<T>({
  confirmWith,
  work,
  onDone,
  onCancel,
}: Readonly<{ confirmWith: TwoStepState['confirmWith']; work: (secret: string) => Promise<T>; onDone: (value: T) => void; onCancel: () => void }>) {
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setError(null);
    try {
      onDone(await work(secret.trim()));
    } catch (failure) {
      setError(problem(failure));
      throw failure;
    }
  };
  return (
    <form
      class="profile-form"
      onSubmit={(event) => {
        event.preventDefault();
        void go().catch(() => undefined);
      }}
      noValidate
    >
      <SecretField confirmWith={confirmWith} value={secret} onValue={setSecret} error={error} />
      <div class="settings-row-actions">
        <Button variant="ghost" onClick={onCancel}>
          {t('profile.cancel')}
        </Button>
        <Button variant="primary" icon="lock" onClick={go} disabled={!secret.trim()} onError={() => undefined}>
          {t('profile.confirm.continue')}
        </Button>
      </div>
    </form>
  );
}

/** The password box, or the code box when two-step sign-in is on. */
export function SecretField({
  confirmWith,
  value,
  onValue,
  error,
}: Readonly<{ confirmWith: TwoStepState['confirmWith']; value: string; onValue: (value: string) => void; error?: string | null }>) {
  if (confirmWith === 'code') {
    return (
      <TextField
        label={t('profile.confirm.code')}
        hint={t('profile.confirm.codeHint')}
        value={value}
        onValue={(text) => onValue(text.replaceAll(/[^0-9A-Za-z]/g, '').slice(0, 16))}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={16}
        error={error ?? null}
        autoFocus
      />
    );
  }
  return (
    <TextField
      type="password"
      label={t('profile.confirm.password')}
      hint={t('profile.confirm.passwordHint')}
      value={value}
      onValue={onValue}
      autoComplete="current-password"
      error={error ?? null}
      autoFocus
    />
  );
}

// ---------------------------------------------------------------------------
// The setup, step by step

type Step = 'app' | 'confirm' | 'scan' | 'verify' | 'codes';
const STEPS: readonly Step[] = ['app', 'confirm', 'scan', 'verify', 'codes'];

function stepClass(position: number, current: number): string {
  if (position < current) return 'is-done';
  return position === current ? 'is-current' : '';
}

function openSetup(state: TwoStepState): Promise<TwoStepState | null> {
  return openDialog<TwoStepState>((slot) => <SetupDialog state={state} open={slot.open} done={slot.done} closed={slot.closed} />);
}

function SetupDialog({
  state,
  open,
  done,
  closed,
}: Readonly<{ state: TwoStepState; open: boolean; done: (value: TwoStepState | null) => void; closed: () => void }>) {
  const [step, setStep] = useState<Step>('app');
  const [app, setApp] = useState<AuthenticatorChoice>('google');
  const [setup, setSetup] = useState<TwoStepSetup | null>(null);
  const [codes, setCodes] = useState<{ codes: string[]; state: TwoStepState } | null>(null);

  const close = async () => {
    if (codes) {
      done(codes.state);
      return;
    }
    if (setup) {
      const stop = await confirmDialog({ title: t('profile.twoStep.wizard.leaveTitle'), body: t('profile.twoStep.wizard.leaveBody'), confirmLabel: t('profile.twoStep.wizard.leave'), danger: true });
      if (!stop) return;
      void cancelTwoStep().catch(() => undefined);
    }
    done(null);
  };

  const index = STEPS.indexOf(step) + 1;
  const titles: Record<Step, string> = {
    app: t('profile.twoStep.wizard.app.title'),
    confirm: t('profile.confirm.title'),
    scan: t('profile.twoStep.wizard.scan.title'),
    verify: t('profile.twoStep.wizard.verify.title'),
    codes: t('profile.twoStep.codes.title'),
  };

  return (
    <Dialog
      open={open}
      onClose={() => void close()}
      onClosed={closed}
      title={state.on ? t('profile.twoStep.wizard.titleAnother') : t('profile.twoStep.wizard.title')}
      size="md"
      variant="sheet"
      dismissable={false}
      class="two-step-dialog"
    >
      <ol class="two-step-progress" aria-label={t('profile.twoStep.wizard.progress', { n: index, total: STEPS.length })}>
        {STEPS.map((item, at) => (
          <li key={item} class={stepClass(at + 1, index)} aria-current={at + 1 === index ? 'step' : undefined}>
            <span class="two-step-dot">{at + 1 < index ? <Icon name="check" size={14} /> : at + 1}</span>
          </li>
        ))}
      </ol>
      <h3 class="two-step-step-title">{titles[step]}</h3>
      {step === 'app' ? <PickApp app={app} onApp={setApp} onNext={() => setStep('confirm')} /> : null}
      {step === 'confirm' ? (
        <ItsYouForm
          confirmWith={state.confirmWith}
          work={(secret) => startTwoStep(secret, app)}
          onDone={(made) => {
            setSetup(made);
            setStep('scan');
          }}
          onCancel={() => setStep('app')}
        />
      ) : null}
      {step === 'scan' && setup ? <ScanStep app={app} setup={setup} onNext={() => setStep('verify')} /> : null}
      {step === 'verify' ? (
        <VerifyStep
          app={app}
          onBack={() => setStep('scan')}
          onDone={(made) => {
            setCodes(made);
            setStep('codes');
          }}
        />
      ) : null}
      {step === 'codes' && codes ? (
        <>
          <p class="two-step-success">
            <Icon name="circle-check" size={18} />
            {t('profile.twoStep.wizard.on', { app: t(APP_LABEL[app]) })}
          </p>
          <BackupCodes codes={codes.codes} onDone={() => done(codes.state)} />
        </>
      ) : null}
    </Dialog>
  );
}

function StoreLinks({ store, here }: Readonly<{ store: Store; here: Platform }>) {
  const [shapes, setShapes] = useState<{ android: QrShape; ios: QrShape } | null>(null);
  useEffect(() => {
    if (here !== 'desktop') return;
    let live = true;
    void import('../qr').then((module) => {
      if (live) setShapes({ android: module.qrShape(store.android), ios: module.qrShape(store.ios) });
    });
    return () => {
      live = false;
    };
  }, [store, here]);

  if (here !== 'desktop') {
    const href = here === 'android' ? store.android : store.ios;
    return (
      <a class="btn btn-sm kit-btn two-step-store" href={href} target="_blank" rel="noopener noreferrer">
        <Icon name="download" size={16} />
        {here === 'android' ? t('profile.twoStep.wizard.app.play') : t('profile.twoStep.wizard.app.appStore')}
      </a>
    );
  }
  return (
    <div class="two-step-store-codes">
      <p class="settings-hint">{t('profile.twoStep.wizard.app.scanStore')}</p>
      <div class="two-step-store-row">
        {(['android', 'ios'] as const).map((kind) => (
          <a key={kind} class="two-step-store-code" href={store[kind]} target="_blank" rel="noopener noreferrer">
            {shapes ? <QrSvg shape={shapes[kind]} label={kind === 'android' ? t('profile.twoStep.wizard.app.android') : t('profile.twoStep.wizard.app.iphone')} /> : <span class="two-step-qr-wait" />}
            <span>{kind === 'android' ? t('profile.twoStep.wizard.app.android') : t('profile.twoStep.wizard.app.iphone')}</span>
          </a>
        ))}
      </div>
    </div>
  );
}

function PickApp({ app, onApp, onNext }: Readonly<{ app: AuthenticatorChoice; onApp: (app: AuthenticatorChoice) => void; onNext: () => void }>) {
  const here = platform();
  const choices: readonly AuthenticatorChoice[] = ['google', 'microsoft', 'other'];
  return (
    <div class="two-step-step">
      <p>{t('profile.twoStep.wizard.app.body')}</p>
      <div class="two-step-apps" role="radiogroup" aria-label={t('profile.twoStep.wizard.app.title')}>
        {choices.map((choice) => (
          <div key={choice} class={`two-step-app ${app === choice ? 'is-picked' : ''}`}>
            <button type="button" role="radio" aria-checked={app === choice} class="two-step-app-pick" onClick={() => onApp(choice)}>
              <span class={`two-step-app-icon is-${choice}`} aria-hidden="true">
                <Icon name={choice === 'other' ? 'key-round' : 'lock'} size={20} />
              </span>
              <span class="two-step-app-text">
                <strong>{choice === 'other' ? t('profile.twoStep.app.other') : t(APP_LABEL[choice])}</strong>
                <span class="settings-item-sub">
                  {choice === 'other' ? t('profile.twoStep.wizard.app.otherBody') : t(`profile.twoStep.wizard.app.${choice}Body`)}
                </span>
              </span>
              <span class="two-step-app-mark" aria-hidden="true">
                {app === choice ? <Icon name="circle-check" size={20} /> : null}
              </span>
            </button>
            {app === choice && choice !== 'other' ? <StoreLinks store={STORES[choice]} here={here} /> : null}
          </div>
        ))}
      </div>
      <div class="settings-row-actions">
        <Button variant="primary" iconRight="arrow-right" onClick={onNext}>
          {t('profile.twoStep.wizard.app.have')}
        </Button>
      </div>
    </div>
  );
}

function QrSvg({ shape, label }: Readonly<{ shape: QrShape; label: string }>) {
  return (
    <svg class="two-step-qr" viewBox={`0 0 ${shape.size} ${shape.size}`} role="img" aria-label={label} shape-rendering="crispEdges">
      <path d={shape.path} />
    </svg>
  );
}

/** "JBSW Y3DP EHPK 3PXP": easier to type by hand. */
export function groupKey(key: string): string {
  return key.replaceAll(/(.{4})/g, '$1 ').trim();
}

function ScanStep({ app, setup, onNext }: Readonly<{ app: AuthenticatorChoice; setup: TwoStepSetup; onNext: () => void }>) {
  const here = platform();
  const [shape, setShape] = useState<QrShape | null>(null);
  const [manual, setManual] = useState(here !== 'desktop');
  useEffect(() => {
    let live = true;
    void import('../qr').then((module) => {
      if (live) setShape(module.qrShape(setup.otpauth));
    });
    return () => {
      live = false;
    };
  }, [setup.otpauth]);

  return (
    <div class="two-step-step">
      {here === 'desktop' ? (
        <>
          <p>{t(`profile.twoStep.wizard.scan.${app}`)}</p>
          <div class="two-step-qr-box">{shape ? <QrSvg shape={shape} label={t('profile.twoStep.wizard.scan.qrLabel')} /> : <span class="two-step-qr-wait is-big" />}</div>
        </>
      ) : (
        <>
          <p>{t('profile.twoStep.wizard.scan.phone')}</p>
          <a class="btn btn-primary kit-btn two-step-open" href={setup.otpauth}>
            <Icon name="external-link" size={16} />
            {t('profile.twoStep.wizard.scan.open')}
          </a>
        </>
      )}
      {manual ? (
        <div class="two-step-manual">
          <p class="settings-hint">{t(`profile.twoStep.wizard.scan.manual.${app}`)}</p>
          <dl>
            <dt>{t('profile.twoStep.wizard.scan.account')}</dt>
            <dd>Aird ({setup.account})</dd>
            <dt>{t('profile.twoStep.wizard.scan.key')}</dt>
            <dd class="two-step-key">
              <code>{groupKey(setup.key)}</code>
              <Button size="sm" variant="ghost" icon="copy" onClick={() => copyText(setup.key, t('profile.twoStep.wizard.scan.key'))}>
                {t('profile.twoStep.codes.copy')}
              </Button>
            </dd>
          </dl>
        </div>
      ) : (
        <Button variant="link" size="sm" onClick={() => setManual(true)}>
          {t('profile.twoStep.wizard.scan.cant')}
        </Button>
      )}
      <div class="settings-row-actions">
        <Button variant="primary" iconRight="arrow-right" onClick={onNext}>
          {t('profile.twoStep.wizard.scan.next')}
        </Button>
      </div>
    </div>
  );
}

function VerifyStep({
  app,
  onBack,
  onDone,
}: Readonly<{ app: AuthenticatorChoice; onBack: () => void; onDone: (made: { codes: string[]; state: TwoStepState }) => void }>) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const check = async () => {
    setError(null);
    try {
      const made = await verifyTwoStep(code);
      onDone({ codes: [...made.codes], state: made.state });
    } catch (failure) {
      setError(problem(failure));
      throw failure;
    }
  };
  return (
    <form
      class="two-step-step profile-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (code.length === 6) void check().catch(() => undefined);
      }}
      noValidate
    >
      <p>{t('profile.twoStep.wizard.verify.body', { app: t(APP_LABEL[app]) })}</p>
      <TextField
        label={t('profile.twoStep.wizard.verify.label')}
        value={code}
        onValue={(text) => setCode(text.replaceAll(/\D/g, '').slice(0, 6))}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        inputClass="two-step-code-input"
        error={error}
        autoFocus
      />
      <div class="settings-row-actions">
        <Button variant="ghost" icon="arrow-left" onClick={onBack}>
          {t('profile.twoStep.wizard.back')}
        </Button>
        <Button variant="primary" icon="shield" onClick={check} disabled={code.length !== 6} onError={() => undefined}>
          {t('profile.twoStep.wizard.verify.check')}
        </Button>
      </div>
    </form>
  );
}

function download(codes: readonly string[]): void {
  const text = `${t('profile.twoStep.codes.fileHeading')}\n\n${codes.join('\n')}\n`;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'aird-backup-codes.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The backup codes, shown once: copy or download them, then say they're saved. */
export function BackupCodes({ codes, onDone }: Readonly<{ codes: readonly string[]; onDone: () => void }>) {
  const [saved, setSaved] = useState(false);
  return (
    <div class="two-step-step">
      <p>{t('profile.twoStep.codes.body')}</p>
      <ol class="two-step-codes">
        {codes.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ol>
      <div class="two-step-codes-actions">
        <Button size="sm" variant="secondary" icon="copy" onClick={() => copyText(codes.join('\n'), t('profile.twoStep.backup'))}>
          {t('profile.twoStep.codes.copy')}
        </Button>
        <Button size="sm" variant="secondary" icon="download" onClick={() => download(codes)}>
          {t('profile.twoStep.codes.download')}
        </Button>
      </div>
      <Check label={t('profile.twoStep.codes.saved')} checked={saved} onChange={setSaved} />
      <div class="settings-row-actions">
        <Button variant="primary" icon="check" onClick={onDone} disabled={!saved}>
          {t('profile.twoStep.codes.done')}
        </Button>
      </div>
    </div>
  );
}
