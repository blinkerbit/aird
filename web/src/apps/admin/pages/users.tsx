// People: everyone with an account, with their mailbox and email. Adding,
// changing and removing people, one-time passwords, and inviting someone by
// email. Only Aird makes mailboxes: a person's own comes with their account.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog, Dialog } from '@kit/dialog';
import { Check, Select, TextArea, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import type { AdminPageProps } from '../AdminScreen';
import {
  createUser,
  deleteUser,
  loadCreateOptions,
  loadUser,
  loadUsers,
  resetPassword,
  sendInvite,
  updateUser,
  type AdminUser,
  type AdminUserDetail,
  type AdminUsers,
  type AccountType,
  type CreateOptions,
  type UserChanges,
} from '../api';
import { attempt, CopyRow, Outcome, problem, toastProblem, useSubmitButton, Warning, whenText } from '../common';

const BASE = '/admin/users';
type Role = 'user' | 'admin';

/** A secret shown once: a one-time password or a service account's token. */
interface Secret {
  readonly title: string;
  readonly label: string;
  readonly value: string;
}

export function UsersPage({ action, id }: Readonly<AdminPageProps>) {
  const [data, setData] = useState<AdminUsers | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('');
  const [secret, setSecret] = useState<Secret | null>(null);

  const load = () => {
    setFailed(false);
    loadUsers().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.users.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={8} />;

  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? data.users.filter((user) => [user.username, user.displayName, user.mailbox ?? '', user.recoveryEmail ?? ''].some((text) => text.toLowerCase().includes(needle)))
    : data.users;
  const editing = action === 'edit' && id ? Number(id) : null;

  return (
    <>
      {secret ? <SecretDialog secret={secret} onClose={() => setSecret(null)} /> : null}
      <SettingsGroup
        title={t('admin.users.title')}
        hint={t('admin.users.hint')}
        actions={
          <Button size="sm" variant="primary" icon="user-plus" onClick={() => navigate(`${BASE}/create`)}>
            {t('admin.users.add')}
          </Button>
        }
      >
        <DirectoryNotes data={data} />
        {data.users.length > 8 ? (
          <div class="settings-row">
            <TextField label={t('admin.users.search')} hideLabel icon="search" clearable value={filter} onValue={setFilter} placeholder={t('admin.users.search')} />
          </div>
        ) : null}
        <ul class="settings-list admin-people">
          {shown.map((user) => (
            <PersonRow key={user.id} user={user} data={data} onChanged={load} onSecret={setSecret} />
          ))}
        </ul>
        {shown.length ? null : <p class="settings-row settings-hint">{t('admin.users.noMatch')}</p>}
      </SettingsGroup>
      <InviteForm />
      <CreateDialog
        open={action === 'create'}
        mode={data.createMode}
        onDone={(token) => {
          load();
          if (token) setSecret({ title: t('admin.users.tokenTitle'), label: t('admin.users.token'), value: token });
        }}
      />
      {editing ? <EditDialog key={editing} id={editing} data={data} onSaved={load} /> : null}
    </>
  );
}

function DirectoryNotes({ data }: Readonly<{ data: AdminUsers }>) {
  return (
    <>
      {data.passwordUrl ? <p class="settings-row settings-hint">{t('admin.users.passwordsInAuthentik')}</p> : null}
      {data.createMode === 'directory' ? <p class="settings-row settings-hint">{t('admin.users.createsInAuthentik')}</p> : null}
      {data.directory.state === 'stale' ? <Warning>{t('admin.users.directoryStale', { when: whenText(data.directory.fetchedAt) })}</Warning> : null}
      {data.directory.state === 'unavailable' ? <Warning>{t('admin.users.directoryDown')}</Warning> : null}
    </>
  );
}

function PersonRow({ user, data, onChanged, onSecret }: Readonly<{ user: AdminUser; data: AdminUsers; onChanged: () => void; onSecret: (secret: Secret) => void }>) {
  const me = user.username === data.me;
  const canReset = !data.passwordUrl && !data.ldap && !me;
  return (
    <li class={`settings-item admin-person${user.active ? '' : ' is-inactive'}`}>
      <Icon name={user.role === 'admin' ? 'shield' : 'user'} size={20} />
      <div class="settings-item-main">
        <span class="admin-person-name">
          {user.displayName || user.username}
          {user.role === 'admin' ? <Chip size="sm" label={t('admin.users.roleAdmin')} color="blue" /> : null}
          {user.active ? null : <Chip size="sm" label={t('admin.users.inactive')} />}
          {me ? <Chip size="sm" label={t('admin.users.you')} color="green" /> : null}
        </span>
        <span class="settings-item-sub">
          @{user.username}
          {user.lastLogin ? ` · ${t('admin.users.lastLogin', { when: whenText(user.lastLogin) })}` : ` · ${t('admin.users.neverSignedIn')}`}
        </span>
        <span class="settings-item-sub admin-person-mail">
          <Icon name="mail" size={14} />
          {user.mailbox ?? t('admin.users.noMailbox')}
        </span>
        <span class="settings-item-sub admin-person-mail">
          <Icon name="at-sign" size={14} />
          {user.recoveryEmail ?? t('admin.users.noEmail')}
          {user.recoveryDiffers ? <span class="admin-person-differs">{t('admin.users.authentikEmailDiffers', { email: user.authentik.email })}</span> : null}
        </span>
      </div>
      <div class="settings-row-actions">
        <Button size="sm" variant="ghost" icon="pencil" onClick={() => navigate(`${BASE}/edit/${user.id}`)}>
          {t('admin.users.edit')}
        </Button>
        {canReset ? <ResetButton user={user} onSecret={onSecret} /> : null}
        {me ? null : <DeleteButton user={user} onDeleted={onChanged} />}
      </div>
    </li>
  );
}

function ResetButton({ user, onSecret }: Readonly<{ user: AdminUser; onSecret: (secret: Secret) => void }>) {
  return (
    <Button
      size="sm"
      variant="ghost"
      icon="key-round"
      onClick={async () => {
        const ok = await confirmDialog({
          title: t('admin.users.resetTitle', { name: user.username }),
          body: t('admin.users.resetBody'),
          confirmLabel: t('admin.users.reset'),
        });
        if (!ok) return;
        const made = await resetPassword(user.id);
        onSecret({ title: t('admin.users.resetDone', { name: made.username }), label: t('admin.users.oneTimePassword'), value: made.password });
      }}
      onError={toastProblem}
    >
      {t('admin.users.reset')}
    </Button>
  );
}

function DeleteButton({ user, onDeleted }: Readonly<{ user: AdminUser; onDeleted: () => void }>) {
  return (
    <Button
      size="sm"
      variant="ghost"
      icon="trash"
      onClick={async () => {
        const ok = await confirmDialog({
          title: t('admin.users.deleteTitle', { name: user.username }),
          body: user.mailbox ? t('admin.users.deleteBodyMailbox', { mailbox: user.mailbox }) : t('admin.users.deleteBody'),
          confirmLabel: t('admin.users.delete'),
          danger: true,
        });
        if (!ok) return;
        await deleteUser(user.id);
        markSaved();
        toast({ message: t('admin.users.deleted', { name: user.username }), tone: 'success' });
        onDeleted();
      }}
      onError={toastProblem}
    >
      {t('admin.users.delete')}
    </Button>
  );
}

function SecretDialog({ secret, onClose }: Readonly<{ secret: Secret; onClose: () => void }>) {
  return (
    <Dialog
      open
      onClose={onClose}
      title={secret.title}
      description={t('admin.users.secretHint')}
      dismissable={false}
      footer={
        <Button variant="primary" icon="check" onClick={onClose}>
          {t('admin.done')}
        </Button>
      }
    >
      <CopyRow label={secret.label} value={secret.value} />
    </Dialog>
  );
}

export function InviteForm({ onSent }: Readonly<{ onSent?: () => void }>) {
  const [email, setEmail] = useState('');
  const [full, setFull] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submit = useSubmitButton();
  const send = () =>
    attempt(setError, async () => {
      setDone(null);
      const sent = await sendInvite(email.trim(), full);
      setDone(t('admin.invites.sent', { email: sent.invite?.email ?? email.trim().toLowerCase() }));
      setEmail('');
      markSaved();
      onSent?.();
    });
  return (
    <SettingsGroup title={t('admin.invites.newTitle')} hint={t('admin.invites.newHint')}>
      <form class="settings-row admin-inline-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('admin.invites.email')} type="email" value={email} onValue={setEmail} maxLength={320} autoComplete="off" />
        <Button ref={submit.ref} variant="primary" icon="send" onClick={send} disabled={!email.trim()}>
          {t('admin.invites.send')}
        </Button>
      </form>
      <div class="settings-row">
        <Check label={t('admin.invites.fullAccount')} description={t('admin.invites.fullAccountHint')} checked={full} onChange={setFull} />
      </div>
      <Outcome error={error} done={done} />
    </SettingsGroup>
  );
}

function CreateDialog({ open, mode, onDone }: Readonly<{ open: boolean; mode: 'local' | 'directory'; onDone: (token: string | null) => void }>) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('user');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [groups, setGroups] = useState<readonly string[]>([]);
  const [superuser, setSuperuser] = useState(false);
  const [type, setType] = useState<AccountType>('internal');
  const [path, setPath] = useState('users');
  const [directoryActive, setDirectoryActive] = useState(true);
  const [roles, setRoles] = useState<readonly string[]>([]);
  const [attributes, setAttributes] = useState('{}');
  const [options, setOptions] = useState<CreateOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();

  useEffect(() => {
    if (open && mode === 'directory' && !options) loadCreateOptions().then(setOptions, (failure: unknown) => setError(problem(failure)));
  }, [open, mode]);

  const close = () => navigate(BASE);
  const needsConfirm = !!options?.groups.some((group) => group.superuser && groups.includes(group.id));
  const parsed = attributesOf(attributes);
  const create = () =>
    attempt(setError, async () => {
      const base = { username: username.trim(), password, role };
      const made = await createUser(
        mode === 'directory'
          ? {
              ...base,
              name: name.trim(),
              email: email.trim(),
              type,
              path: path.trim() || 'users',
              active: directoryActive,
              groups,
              roles,
              attributes: parsed ?? {},
              confirmSuperuser: superuser,
            }
          : base,
      );
      toast({ message: t('admin.users.created', { name: made.user.username }), tone: 'success' });
      markSaved();
      setUsername('');
      setPassword('');
      onDone(made.serviceToken);
      close();
    });

  return (
    <Dialog
      open={open}
      onClose={close}
      title={t('admin.users.addTitle')}
      description={mode === 'directory' ? t('admin.users.createsInAuthentik') : t('admin.users.addHint')}
      dismissable={!username && !password}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('admin.cancel')}
          </Button>
          <Button ref={submit.ref} variant="primary" icon="user-plus" onClick={create} disabled={mode === 'directory' && parsed === null}>
            {t('admin.users.create')}
          </Button>
        </>
      }
    >
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('admin.users.username')} value={username} onValue={setUsername} required maxLength={50} autoComplete="off" hint={t('admin.users.usernameHint')} />
        <TextField label={t('admin.users.password')} type="password" value={password} onValue={setPassword} required autoComplete="new-password" hint={t('admin.users.passwordHint')} />
        <Select<Role> label={t('admin.users.role')} value={role} onChange={setRole} options={roleOptions()} />
        {mode === 'directory' ? (
          <>
            <TextField label={t('admin.users.fullName')} value={name} onValue={setName} maxLength={150} />
            <TextField label={t('admin.users.email')} type="email" value={email} onValue={setEmail} maxLength={320} hint={t('admin.users.emailHint')} />
            <Select<AccountType> label={t('admin.users.accountType')} value={type} onChange={setType} options={typeOptions()} hint={t('admin.users.accountTypeHint')} />
            {options?.groups.length ? (
              <fieldset class="admin-checks">
                <legend>{t('admin.users.groups')}</legend>
                {options.groups.map((group) => (
                  <Check
                    key={group.id}
                    label={group.name}
                    description={group.superuser ? t('admin.users.superuserGroup') : undefined}
                    checked={groups.includes(group.id)}
                    onChange={(on) => setGroups(on ? [...groups, group.id] : groups.filter((other) => other !== group.id))}
                  />
                ))}
              </fieldset>
            ) : null}
            {needsConfirm ? <Check label={t('admin.users.confirmSuperuser')} checked={superuser} onChange={setSuperuser} /> : null}
            <details class="admin-more">
              <summary>{t('admin.users.moreDirectory')}</summary>
              <div class="admin-form">
                <Check label={t('admin.users.directoryActive')} checked={directoryActive} onChange={setDirectoryActive} />
                <TextField label={t('admin.users.path')} value={path} onValue={setPath} maxLength={200} hint={t('admin.users.pathHint')} />
                {options?.roles.length ? (
                  <fieldset class="admin-checks">
                    <legend>{t('admin.users.roles')}</legend>
                    {options.roles.map((item) => (
                      <Check
                        key={item.id}
                        label={item.name}
                        checked={roles.includes(item.id)}
                        onChange={(on) => setRoles(on ? [...roles, item.id] : roles.filter((other) => other !== item.id))}
                      />
                    ))}
                  </fieldset>
                ) : null}
                <TextArea
                  label={t('admin.users.attributes')}
                  value={attributes}
                  onValue={setAttributes}
                  rows={3}
                  spellcheck={false}
                  hint={t('admin.users.attributesHint')}
                  error={parsed === null ? t('admin.users.attributesInvalid') : undefined}
                />
              </div>
            </details>
          </>
        ) : null}
      </form>
      <Outcome error={error} />
    </Dialog>
  );
}

function typeOptions() {
  return [
    { value: 'internal' as const, label: t('admin.users.typeInternal') },
    { value: 'external' as const, label: t('admin.users.typeExternal') },
    { value: 'service_account' as const, label: t('admin.users.typeService') },
  ];
}

/** Authentik attributes as an object, {} when empty, or null when it isn't a JSON object. */
function attributesOf(raw: string): Readonly<Record<string, unknown>> | null {
  if (!raw.trim()) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function roleOptions() {
  return [
    { value: 'user' as const, label: t('admin.users.roleUser') },
    { value: 'admin' as const, label: t('admin.users.roleAdmin') },
  ];
}

/** Only what was changed: the server keeps the rest, and an unchanged Aird account name isn't checked again. */
function changesOf(user: AdminUserDetail, draft: Required<UserChanges>): UserChanges {
  const changes: { -readonly [K in keyof UserChanges]: UserChanges[K] } = {};
  if (draft.username !== user.username) changes.username = draft.username;
  if (draft.displayName !== user.displayName) changes.displayName = draft.displayName;
  if (draft.role !== user.role) changes.role = draft.role;
  if (draft.active !== user.active) changes.active = draft.active;
  if (draft.authentikUsername !== user.authentikUsername) changes.authentikUsername = draft.authentikUsername;
  if (draft.email !== (user.email ?? '')) changes.email = draft.email;
  if (draft.password) changes.password = draft.password;
  return changes;
}

function EditDialog({ id, data, onSaved }: Readonly<{ id: number; data: AdminUsers; onSaved: () => void }>) {
  const [user, setUser] = useState<AdminUserDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = () => navigate(BASE);

  useEffect(() => {
    loadUser(id).then(setUser, (failure: unknown) => setError(problem(failure)));
  }, [id]);

  return (
    <Dialog open onClose={close} title={user ? t('admin.users.editTitle', { name: user.username }) : t('admin.users.edit')} size="md">
      {user ? <EditForm user={user} data={data} onSaved={onSaved} onClose={close} /> : <Outcome error={error} />}
      {user || error ? null : <Skeleton lines={5} />}
    </Dialog>
  );
}

function EditForm({ user, data, onSaved, onClose }: Readonly<{ user: AdminUserDetail; data: AdminUsers; onSaved: () => void; onClose: () => void }>) {
  const [username, setUsername] = useState(user.username);
  const [displayName, setDisplayName] = useState(user.displayName);
  const [role, setRole] = useState<Role>(user.role);
  const [active, setActive] = useState(user.active);
  const [email, setEmail] = useState(user.email ?? '');
  const [authentik, setAuthentik] = useState(user.authentikUsername);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const self = user.username === data.me;
  const passwordHere = !data.passwordUrl && !data.ldap;

  const save = () =>
    attempt(setError, async () => {
      const changes = changesOf(user, { username: username.trim(), displayName: displayName.trim(), role, active, authentikUsername: authentik.trim(), email: email.trim(), password });
      const saved = Object.keys(changes).length ? await updateUser(user.id, changes) : user;
      toast({ message: t('admin.users.saved', { name: saved.username }), tone: 'success' });
      markSaved();
      onSaved();
      onClose();
    });

  return (
    <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
      <TextField label={t('admin.users.username')} value={username} onValue={setUsername} maxLength={50} autoComplete="off" />
      <TextField label={t('admin.users.displayName')} value={displayName} onValue={setDisplayName} maxLength={80} />
      <TextField label={t('admin.users.email')} type="email" value={email} onValue={setEmail} maxLength={320} hint={t('admin.users.emailEditHint')} />
      <p class="settings-hint admin-form-note">
        <Icon name="mail" size={14} />
        {user.mailbox ? t('admin.users.mailboxIs', { mailbox: user.mailbox }) : t('admin.users.noMailbox')}
      </p>
      <Select<Role> label={t('admin.users.role')} value={role} onChange={setRole} options={roleOptions()} />
      <Check variant="switch" label={t('admin.users.active')} description={self ? t('admin.users.selfHint') : t('admin.users.activeHint')} checked={active} onChange={setActive} disabled={self} />
      <TextField label={t('admin.users.authentikUsername')} value={authentik} onValue={setAuthentik} maxLength={128} hint={t('admin.users.authentikUsernameHint')} />
      {passwordHere ? (
        <TextField label={t('admin.users.newPassword')} type="password" value={password} onValue={setPassword} autoComplete="new-password" hint={t('admin.users.newPasswordHint')} />
      ) : (
        <p class="settings-hint">{data.ldap ? t('admin.users.passwordsInLdap') : t('admin.users.passwordsInAuthentik')}</p>
      )}
      <Outcome error={error} />
      <div class="admin-form-foot">
        <Button variant="ghost" onClick={onClose}>
          {t('admin.cancel')}
        </Button>
        <Button ref={submit.ref} variant="primary" icon="check" onClick={save}>
          {t('admin.save')}
        </Button>
      </div>
    </form>
  );
}
