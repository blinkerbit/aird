// Password and security: change the password (or where to change it), two-step
// sign-in, the recovery email that "Forgot password?" writes to (verified with
// a mailed code; a new address needs the password, or the authenticator code
// once two-step is on), passkeys, end-to-end encryption (./e2ee, only with its
// flag), and the chat encryption key's backup.
import type { ComponentType } from 'preact';
import { loadStrings } from '@lib/i18n';
import { useEffect, useState } from 'preact/hooks';
import { getAction, useAction } from '@actions';
import { Button } from '@kit/button';
import { confirmDialog, promptDialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { openCommandBar, t, useMe } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import {
  cancelRecoveryChange,
  changePassword,
  confirmRecoveryCode,
  loadPasskeys,
  removePasskey,
  sendRecoveryCode,
  type AccountOverview,
  type Passkey,
  type RecoveryEmailState,
} from '../api';
import { addPasskey, passkeysSupported } from '../passkeys';
import type { ProfilePageProps } from '../ProfileScreen';
import { refreshOverview } from '../state';
import { agoText, dateText, Outcome, problem, useHoldReloads, useSubmitButton } from './common';
import { SecretField, TwoStepGroup } from './two-step';

export function SecurityPage({ account }: Readonly<ProfilePageProps>) {
  const who = useMe();
  // With end-to-end encryption on, chat's action no longer applies (the recovery kit replaces the old key): the card
  // goes too. Not while chat hasn't said yet (its actions not registered): the card stays as before.
  const chatKeyGone = useAction('chat.key-backup') === null && getAction('chat.key-backup') !== undefined;
  return (
    <>
      <PasswordGroup account={account} />
      {account.recovery ? <TwoStepGroup /> : null}
      {account.recovery ? <RecoveryGroup state={account.recovery} /> : null}
      {account.passkeys ? <PasskeysGroup /> : null}
      {who?.flags['e2ee'] === true ? <E2EEGroup /> : null}
      {who?.plugins['direct_messages'] && !chatKeyGone ? <ChatKeyGroup /> : null}
    </>
  );
}

function PasswordGroup({ account }: Readonly<{ account: AccountOverview }>) {
  const { kind, url } = account.password;
  if (kind === 'authentik') {
    return (
      <SettingsGroup title={t('profile.password.title')}>
        <div class="settings-row profile-note">
          <p>{t('profile.password.authentik')}</p>
          {url ? (
            <a class="btn btn-sm btn-primary kit-btn" href={url}>
              <Icon name="external-link" size={16} />
              {t('profile.password.authentikLink')}
            </a>
          ) : null}
        </div>
      </SettingsGroup>
    );
  }
  if (kind === 'ldap') {
    return (
      <SettingsGroup title={t('profile.password.title')}>
        <p class="settings-row settings-hint">{t('profile.password.ldap')}</p>
      </SettingsGroup>
    );
  }
  return <PasswordForm />;
}

function PasswordForm() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  useHoldReloads(Boolean(current || next || again));
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submit = useSubmitButton();
  const differs = again.length > 0 && again !== next;

  const save = async () => {
    setError(null);
    setDone(null);
    if (!current || !next) {
      setError(t('profile.password.fillIn'));
      return;
    }
    if (next !== again) {
      setError(t('profile.password.differs'));
      return;
    }
    try {
      const result = await changePassword(current, next);
      setCurrent('');
      setNext('');
      setAgain('');
      markSaved();
      setDone(result.signedOutOthers > 0 ? t('profile.password.changedOthers', { count: result.signedOutOthers }) : t('profile.password.changed'));
    } catch (failure) {
      setError(problem(failure));
      throw failure;
    }
  };

  const type = show ? 'text' : 'password';
  return (
    <SettingsGroup title={t('profile.password.title')} hint={t('profile.password.hint')}>
      <form class="settings-row profile-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField type={type} label={t('profile.password.current')} value={current} onValue={setCurrent} autoComplete="current-password" />
        <TextField type={type} label={t('profile.password.new')} value={next} onValue={setNext} autoComplete="new-password" hint={t('profile.password.rules')} />
        <TextField
          type={type}
          label={t('profile.password.again')}
          value={again}
          onValue={setAgain}
          autoComplete="new-password"
          error={differs ? t('profile.password.differs') : null}
        />
        <div class="settings-row-actions">
          <Button variant="ghost" size="sm" icon={show ? 'eye-off' : 'eye'} onClick={() => setShow(!show)} aria-pressed={show}>
            {show ? t('profile.password.hide') : t('profile.password.show')}
          </Button>
          <Button ref={submit.ref} variant="primary" icon="lock" onClick={save}>
            {t('profile.password.save')}
          </Button>
        </div>
      </form>
      <Outcome error={error} done={done} />
    </SettingsGroup>
  );
}

function RecoveryGroup({ state }: Readonly<{ state: RecoveryEmailState }>) {
  const [email, setEmail] = useState('');
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  useHoldReloads(Boolean(email.trim() || code.trim() || secret));
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const sendForm = useSubmitButton();
  const codeForm = useSubmitButton();

  const act = async (work: () => Promise<RecoveryEmailState>, message: (next: RecoveryEmailState) => string) => {
    setError(null);
    setDone(null);
    try {
      const next = await work();
      await refreshOverview();
      markSaved();
      setDone(message(next));
    } catch (failure) {
      setError(problem(failure));
      throw failure;
    }
  };

  const verifyCurrent = () => act(() => sendRecoveryCode(state.email ?? ''), (next) => t('profile.recovery.codeSent', { email: next.pending ?? '' }));
  const sendNew = () =>
    act(
      () => sendRecoveryCode(email.trim(), secret.trim()),
      (next) => t('profile.recovery.codeSent', { email: next.pending ?? '' }),
    ).then(() => {
      setEmail('');
      setSecret('');
    });

  return (
    <SettingsGroup title={t('profile.recovery.title')} hint={t('profile.recovery.hint', { domain: state.domain || t('profile.recovery.ourDomain') })}>
      <div class="settings-row profile-note recovery-current">
        {state.email ? (
          <>
            <p>
              {t('profile.recovery.current')} <strong>{state.email}</strong>{' '}
              {state.verified ? (
                <span class="recovery-badge is-verified">
                  <Icon name="circle-check" size={14} />
                  {t('profile.recovery.verified')}
                </span>
              ) : null}
            </p>
            {state.verified === false && !state.pending ? (
              <div class="recovery-unverified">
                <p class="settings-warning">
                  <Icon name="warning" size={16} />
                  {t('profile.recovery.unverified')}
                </p>
                <Button size="sm" variant="primary" icon="mail" onClick={verifyCurrent} onError={() => undefined}>
                  {t('profile.recovery.verify')}
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <p class="settings-warning">
            <Icon name="warning" size={16} />
            {t('profile.recovery.none')}
          </p>
        )}
      </div>
      {state.pending ? (
        <form class="settings-row profile-form" onSubmit={codeForm.onSubmit} onKeyDown={codeForm.onKeyDown} noValidate>
          <p class="settings-hint">{t('profile.recovery.sent', { email: state.pending })}</p>
          <TextField
            label={t('profile.recovery.code')}
            value={code}
            onValue={(value) => setCode(value.replaceAll(/\D/g, '').slice(0, 12))}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={12}
          />
          <div class="settings-row-actions">
            <Button variant="ghost" onClick={() => act(cancelRecoveryChange, () => t('profile.recovery.cancelled'))}>
              {t('profile.recovery.cancel')}
            </Button>
            <Button
              ref={codeForm.ref}
              variant="primary"
              icon="check"
              onClick={() =>
                act(
                  () => confirmRecoveryCode(code),
                  (next) => t('profile.recovery.changed', { email: next.email ?? '' }),
                ).then(() => setCode(''))
              }
            >
              {t('profile.recovery.confirm')}
            </Button>
          </div>
        </form>
      ) : (
        <form class="settings-row profile-form recovery-change" onSubmit={sendForm.onSubmit} onKeyDown={sendForm.onKeyDown} noValidate>
          <TextField
            type="email"
            label={state.email ? t('profile.recovery.newLabel') : t('profile.recovery.label')}
            value={email}
            onValue={setEmail}
            autoComplete="email"
            maxLength={320}
          />
          {email.trim() ? (
            <>
              <SecretField confirmWith={state.confirmWith} value={secret} onValue={setSecret} />
              <p class="settings-hint">{state.confirmWith === 'code' ? t('profile.recovery.whyCode') : t('profile.recovery.whyPassword')}</p>
            </>
          ) : null}
          <div class="settings-row-actions">
            <Button ref={sendForm.ref} variant="secondary" icon="send" onClick={sendNew} disabled={!email.trim() || !secret.trim()}>
              {t('profile.recovery.send')}
            </Button>
          </div>
        </form>
      )}
      <Outcome error={error} done={done} />
    </SettingsGroup>
  );
}

function PasskeysGroup() {
  const [items, setItems] = useState<readonly Passkey[] | null>(null);
  const [failed, setFailed] = useState(false);
  const supported = passkeysSupported();

  const load = () => {
    setFailed(false);
    loadPasskeys().then(
      (data) => setItems(data.credentials),
      () => setFailed(true),
    );
  };
  useEffect(load, []);

  const add = async () => {
    const name = await promptDialog({
      title: t('profile.passkeys.nameTitle'),
      label: t('profile.passkeys.name'),
      body: t('profile.passkeys.nameHint'),
      value: t('profile.passkeys.defaultName'),
      confirmLabel: t('profile.passkeys.create'),
      validate: (text) => (text.trim().length > 60 ? t('profile.passkeys.nameLong') : null),
    });
    if (name === null) return;
    try {
      await addPasskey(name.trim() || t('profile.passkeys.defaultName'));
    } catch (failure) {
      const cancelled = failure instanceof DOMException && failure.name === 'NotAllowedError';
      toast({ message: cancelled ? t('profile.passkeys.cancelled') : t('profile.passkeys.failed'), tone: cancelled ? 'neutral' : 'error' });
      throw failure;
    }
    markSaved();
    toast({ message: t('profile.passkeys.added'), tone: 'success' });
    load();
  };

  const remove = async (item: Passkey) => {
    const ok = await confirmDialog({
      title: t('profile.passkeys.removeTitle'),
      body: t('profile.passkeys.removeBody', { name: item.nickname || t('profile.passkeys.defaultName') }),
      confirmLabel: t('profile.passkeys.remove'),
      danger: true,
    });
    if (!ok) return;
    await removePasskey(item.id);
    setItems((list) => (list ?? []).filter((other) => other.id !== item.id));
    markSaved();
    toast({ message: t('profile.passkeys.removed'), tone: 'success' });
  };

  let body;
  if (failed) body = <Outcome error={t('profile.passkeys.loadFailed')} />;
  else if (!items) body = <Skeleton lines={2} />;
  else if (!items.length) body = <EmptyState icon="fingerprint" title={t('profile.passkeys.none')} body={t('profile.passkeys.noneBody')} />;
  else {
    body = (
      <ul class="settings-list">
        {items.map((item) => (
          <li key={item.id} class="settings-item">
            <Icon name="fingerprint" size={20} />
            <div class="settings-item-main">
              <span>{item.nickname || t('profile.passkeys.defaultName')}</span>
              <span class="settings-item-sub">
                {t('profile.passkeys.addedOn', { date: dateText(item.createdAt) })}
                {item.lastUsedAt ? ` · ${t('profile.passkeys.lastUsed', { when: agoText(item.lastUsedAt) })}` : ''}
              </span>
            </div>
            <Button size="sm" variant="ghost" icon="trash" onClick={() => remove(item)} onError={(failure) => toast({ message: problem(failure), tone: 'error' })}>
              {t('profile.passkeys.remove')}
            </Button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <SettingsGroup
      title={t('profile.passkeys.title')}
      hint={t('profile.passkeys.hint')}
      actions={
        supported ? (
          <Button size="sm" variant="soft" icon="plus" onClick={add} onError={() => undefined}>
            {t('profile.passkeys.add')}
          </Button>
        ) : undefined
      }
    >
      {supported ? null : <p class="settings-row settings-hint">{t('profile.passkeys.unsupported')}</p>}
      {body}
    </SettingsGroup>
  );
}

/** End-to-end encryption's card (./e2ee), loaded on its own the first time it shows. */
function E2EEGroup() {
  const [Card, setCard] = useState<ComponentType | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // The keys strings are a lazy catalog (lib/i18n LAZY): load them with the card.
    Promise.all([import('./e2ee'), loadStrings('keys')]).then(
      ([module]) => setCard(() => module.E2EECard),
      () => setFailed(true),
    );
  }, []);
  if (Card) return <Card />;
  return <SettingsGroup title={t('keys.card.title')}>{failed ? <Outcome error={t('keys.loadFailed')} /> : <Skeleton lines={2} />}</SettingsGroup>;
}

function ChatKeyGroup() {
  const backup = useAction('chat.key-backup');
  return (
    <SettingsGroup title={t('profile.chatKey.title')} hint={t('profile.chatKey.hint')}>
      <div class="settings-row">
        <Button variant="secondary" icon="lock" onClick={() => (backup ? backup.run() : openCommandBar(t('profile.chatKey.search')))}>
          {t('profile.chatKey.open')}
        </Button>
      </div>
    </SettingsGroup>
  );
}
