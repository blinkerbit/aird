// Invites: suggestions waiting for an admin, invites that were sent, and the
// Authentik settings that send them. Sending, resending and withdrawing call
// Authentik; its invitation emails go out through Aird's mail relay.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { Check, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import type { TagColor } from '@contracts/wire.generated';
import {
  inviteAction,
  linkEnrollment,
  loadDirectorySecrets,
  loadInvites,
  saveDirectory,
  type Directory,
  type DirectorySecrets,
  type Invite,
} from '../api';
import { attempt, CopyRow, dateText, Outcome, toastProblem, useSubmitButton, Warning, whenText } from '../common';
import { InviteForm } from './users';

type Listing = { readonly invites: readonly Invite[]; readonly directory: Directory };

const STATUS_COLOR: Readonly<Record<string, TagColor>> = {
  pending: 'amber',
  sending: 'blue',
  sent: 'blue',
  opened: 'cyan',
  otp_ok: 'teal',
  enrolled: 'green',
  expired: 'neutral',
  rejected: 'neutral',
  withdrawn: 'neutral',
};

export function InvitesPage() {
  const [data, setData] = useState<Listing | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadInvites().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.invites.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={8} />;

  const waiting = data.invites.filter((invite) => invite.status === 'pending');
  const open = data.invites.filter((invite) => invite.status !== 'pending' && (invite.canResend || invite.status === 'sending'));
  const earlier = data.invites.filter((invite) => invite.status !== 'pending' && !invite.canResend && invite.status !== 'sending');

  return (
    <>
      {data.directory.ready ? null : <Warning>{t('admin.invites.directoryOff')}</Warning>}
      <InviteForm onSent={load} />
      <InviteGroup title={t('admin.invites.waiting')} hint={t('admin.invites.waitingHint')} invites={waiting} empty={t('admin.invites.noneWaiting')} onChanged={load} />
      <InviteGroup title={t('admin.invites.open')} invites={open} empty={t('admin.invites.noneOpen')} onChanged={load} />
      {earlier.length ? <InviteGroup title={t('admin.invites.earlier')} invites={earlier} empty="" onChanged={load} /> : null}
      <LinkForm />
      <DirectoryForm directory={data.directory} onSaved={(directory) => setData({ ...data, directory })} />
    </>
  );
}

function InviteGroup({ title, hint, invites, empty, onChanged }: Readonly<{ title: string; hint?: string; invites: readonly Invite[]; empty: string; onChanged: () => void }>) {
  return (
    <SettingsGroup title={title} hint={hint}>
      {invites.length ? (
        <ul class="settings-list">
          {invites.map((invite) => (
            <InviteRow key={invite.id} invite={invite} onChanged={onChanged} />
          ))}
        </ul>
      ) : (
        <p class="settings-row settings-hint">{empty}</p>
      )}
    </SettingsGroup>
  );
}

function InviteRow({ invite, onChanged }: Readonly<{ invite: Invite; onChanged: () => void }>) {
  const [full, setFull] = useState(true);
  const act = async (action: 'approve' | 'reject' | 'resend' | 'withdraw', done: string) => {
    await inviteAction(invite.id, action, action === 'approve' ? { fullAccount: full } : {});
    markSaved();
    toast({ message: done, tone: 'success' });
    onChanged();
  };
  return (
    <li class="settings-item admin-invite">
      <Icon name="mail" size={20} />
      <div class="settings-item-main">
        <span class="admin-person-name">
          {invite.email}
          <Chip size="sm" label={t(`admin.invites.status.${invite.status}`)} color={STATUS_COLOR[invite.status] ?? 'neutral'} />
        </span>
        <span class="settings-item-sub">{inviteLine(invite)}</span>
      </div>
      <div class="settings-row-actions">
        {invite.status === 'pending' ? (
          <>
            <Check size="sm" label={t('admin.invites.fullAccountShortLabel')} checked={full} onChange={setFull} />
            <Button size="sm" variant="primary" icon="send" onClick={() => act('approve', t('admin.invites.sent', { email: invite.email }))} onError={toastProblem}>
              {t('admin.invites.approve')}
            </Button>
            <Button size="sm" variant="ghost" icon="x" onClick={() => act('reject', t('admin.invites.rejected', { email: invite.email }))} onError={toastProblem}>
              {t('admin.invites.reject')}
            </Button>
          </>
        ) : null}
        {invite.canResend ? (
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => act('resend', t('admin.invites.resent', { email: invite.email }))} onError={toastProblem}>
            {t('admin.invites.resend')}
          </Button>
        ) : null}
        {invite.canWithdraw ? (
          <Button
            size="sm"
            variant="ghost"
            icon="ban"
            onClick={async () => {
              const ok = await confirmDialog({ title: t('admin.invites.withdrawTitle', { email: invite.email }), body: t('admin.invites.withdrawBody'), confirmLabel: t('admin.invites.withdraw'), danger: true });
              if (ok) await act('withdraw', t('admin.invites.withdrawn', { email: invite.email }));
            }}
            onError={toastProblem}
          >
            {t('admin.invites.withdraw')}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function inviteLine(invite: Invite): string {
  const parts: string[] = [];
  if (invite.nominatedBy) parts.push(t('admin.invites.by', { name: invite.nominatedBy }));
  if (invite.createdAt) parts.push(dateText(invite.createdAt));
  if (invite.expiresAt && invite.canWithdraw) parts.push(t('admin.invites.expires', { when: whenText(invite.expiresAt) }));
  if (invite.authentikUsername) parts.push(`@${invite.authentikUsername}`);
  parts.push(invite.fullAccount ? t('admin.invites.fullAccountShort') : t('admin.invites.basicAccountShort'));
  return parts.join(' · ');
}

function LinkForm() {
  const [username, setUsername] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submit = useSubmitButton();
  const link = () =>
    attempt(setError, async () => {
      setDone(null);
      await linkEnrollment(username.trim());
      setDone(t('admin.invites.linked', { name: username.trim() }));
      setUsername('');
      markSaved();
    });
  return (
    <SettingsGroup title={t('admin.invites.linkTitle')} hint={t('admin.invites.linkHint')}>
      <form class="settings-row admin-inline-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('admin.invites.authentikUsername')} value={username} onValue={setUsername} maxLength={150} autoComplete="off" />
        <Button ref={submit.ref} variant="secondary" icon="link" onClick={link} disabled={!username.trim()}>
          {t('admin.invites.link')}
        </Button>
      </form>
      <Outcome error={error} done={done} />
    </SettingsGroup>
  );
}

function DirectoryForm({ directory, onSaved }: Readonly<{ directory: Directory; onSaved: (directory: Directory) => void }>) {
  const [enabled, setEnabled] = useState(directory.enabled);
  const [baseUrl, setBaseUrl] = useState(directory.baseUrl);
  const [token, setToken] = useState('');
  const [flowId, setFlowId] = useState(directory.flowId);
  const [fromAddress, setFromAddress] = useState(directory.fromAddress);
  const [publicBase, setPublicBase] = useState(directory.publicBase);
  const [relayPort, setRelayPort] = useState(String(directory.relayPort));
  const [secrets, setSecrets] = useState<DirectorySecrets | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();

  const save = () =>
    attempt(setError, async () => {
      const saved = await saveDirectory({ enabled, baseUrl, flowId, fromAddress, publicBase, relayPort: Number(relayPort), ...(token ? { token } : {}) });
      setToken('');
      markSaved();
      onSaved(saved);
    });

  return (
    <SettingsGroup title={t('admin.directory.title')} hint={t('admin.directory.hint')}>
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <Check variant="switch" label={t('admin.directory.enabled')} description={t('admin.directory.enabledHint')} checked={enabled} onChange={setEnabled} />
        <TextField label={t('admin.directory.baseUrl')} type="url" value={baseUrl} onValue={setBaseUrl} maxLength={512} placeholder="https://auth.example.org" />
        <TextField
          label={t('admin.directory.token')}
          type="password"
          value={token}
          onValue={setToken}
          autoComplete="off"
          hint={directory.tokenSet ? t('admin.directory.tokenSet') : t('admin.directory.tokenMissing')}
        />
        <TextField label={t('admin.directory.flowId')} value={flowId} onValue={setFlowId} maxLength={200} hint={t('admin.directory.flowIdHint')} />
        <TextField label={t('admin.directory.fromAddress')} type="email" value={fromAddress} onValue={setFromAddress} maxLength={320} />
        <TextField label={t('admin.directory.publicBase')} type="url" value={publicBase} onValue={setPublicBase} maxLength={512} hint={t('admin.directory.publicBaseHint')} />
        <TextField label={t('admin.directory.relayPort')} type="number" value={relayPort} onValue={setRelayPort} min={1} max={65535} />
        <Outcome error={error} />
        <div class="admin-form-foot">
          <Button ref={submit.ref} variant="primary" icon="check" onClick={save}>
            {t('admin.save')}
          </Button>
        </div>
      </form>
      <div class="settings-row admin-secrets">
        {secrets ? (
          <>
            {directory.relayUsername ? <CopyRow label={t('admin.directory.relayUsername')} value={directory.relayUsername} /> : null}
            {secrets.relayPassword ? <CopyRow label={t('admin.directory.relayPassword')} value={secrets.relayPassword} /> : null}
            {secrets.webhookToken ? <CopyRow label={t('admin.directory.webhookToken')} value={secrets.webhookToken} hint={t('admin.directory.webhookHint')} /> : null}
          </>
        ) : (
          <Button size="sm" variant="ghost" icon="eye" onClick={async () => setSecrets(await loadDirectorySecrets())} onError={toastProblem}>
            {t('admin.directory.showSecrets')}
          </Button>
        )}
      </div>
    </SettingsGroup>
  );
}
