// LDAP directories (only while LDAP sign-in is on): where Aird looks people
// up. The old "Sync users" button is not here: it never ran, and the sync it
// was meant to start would delete every person who is not in the directory.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { Check, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import type { AdminPageProps } from '../AdminScreen';
import { createLdap, deleteLdap, loadLdap, updateLdap, type LdapConfig, type LdapFields, type LdapSync } from '../api';
import { attempt, Outcome, toastProblem, useSubmitButton, whenText } from '../common';

const BLANK: LdapFields = { name: '', server: '', baseDn: '', memberAttribute: 'member', userTemplate: '' };

export function LdapPage({ action, id }: Readonly<AdminPageProps>) {
  const [data, setData] = useState<{ readonly configs: readonly LdapConfig[]; readonly syncs: readonly LdapSync[] } | null>(null);
  const [failed, setFailed] = useState(false);
  // The old /admin/ldap/edit/<id> opens that directory's form.
  const [editing, setEditing] = useState<number | null>(action === 'edit' && id ? Number(id) : null);
  const load = () => {
    setFailed(false);
    loadLdap().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.ldap.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={6} />;

  return (
    <>
      <SettingsGroup title={t('admin.ldap.title')} hint={t('admin.ldap.hint')}>
        <p class="settings-row settings-hint">{t('admin.ldap.noSync')}</p>
        <ul class="settings-list">
          {data.configs.map((config) =>
            editing === config.id ? (
              <li key={config.id} class="settings-item admin-edit-row">
                <LdapForm
                  initial={config}
                  onDone={() => {
                    setEditing(null);
                    load();
                  }}
                  onCancel={() => setEditing(null)}
                />
              </li>
            ) : (
              <ConfigRow key={config.id} config={config} onEdit={() => setEditing(config.id)} onChanged={load} />
            ),
          )}
        </ul>
        {data.configs.length ? null : <p class="settings-row settings-hint">{t('admin.ldap.none')}</p>}
      </SettingsGroup>
      <SettingsGroup title={t('admin.ldap.newTitle')}>
        <LdapForm initial={null} onDone={load} />
      </SettingsGroup>
      {data.syncs.length ? (
        <SettingsGroup title={t('admin.ldap.history')}>
          <ul class="settings-list">
            {data.syncs.map((sync) => (
              <li key={sync.id} class="settings-item">
                <Icon name={sync.error ? 'circle-alert' : 'history'} size={18} />
                <div class="settings-item-main">
                  <span>
                    {sync.config} · {whenText(sync.at)}
                  </span>
                  <span class="settings-item-sub">
                    {t('admin.ldap.syncCounts', { found: sync.found, created: sync.created, removed: sync.removed })}
                    {sync.error ? ` · ${sync.error}` : ''}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
    </>
  );
}

function ConfigRow({ config, onEdit, onChanged }: Readonly<{ config: LdapConfig; onEdit: () => void; onChanged: () => void }>) {
  const [busy, setBusy] = useState(false);
  const toggle = async (active: boolean) => {
    setBusy(true);
    try {
      await updateLdap(config.id, { active });
      markSaved();
      onChanged();
    } catch (failure) {
      toastProblem(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li class={`settings-item${config.active ? '' : ' is-inactive'}`}>
      <Check variant="switch" label={t('admin.ldap.activeOf', { name: config.name })} checked={config.active} onChange={(on) => void toggle(on)} disabled={busy} class="admin-pick" />
      <div class="settings-item-main">
        <span class="admin-person-name">
          {config.name}
          {config.active ? null : <Chip size="sm" label={t('admin.ldap.inactive')} />}
        </span>
        <span class="settings-item-sub">
          <code>{config.server}</code> · <code>{config.baseDn}</code>
        </span>
        <span class="settings-item-sub">{t('admin.ldap.memberIs', { attribute: config.memberAttribute })}</span>
      </div>
      <div class="settings-row-actions">
        <Button size="sm" variant="ghost" icon="pencil" onClick={onEdit}>
          {t('admin.edit')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="trash"
          onClick={async () => {
            const ok = await confirmDialog({ title: t('admin.ldap.deleteTitle', { name: config.name }), body: t('admin.ldap.deleteBody'), confirmLabel: t('admin.delete'), danger: true });
            if (!ok) return;
            await deleteLdap(config.id);
            markSaved();
            onChanged();
          }}
          onError={toastProblem}
        >
          {t('admin.delete')}
        </Button>
      </div>
    </li>
  );
}

function LdapForm({ initial, onDone, onCancel }: Readonly<{ initial: LdapConfig | null; onDone: () => void; onCancel?: () => void }>) {
  const [fields, setFields] = useState<LdapFields>(initial ?? BLANK);
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const set = (patch: Partial<LdapFields>) => setFields({ ...fields, ...patch });
  const save = () =>
    attempt(setError, async () => {
      const body = { name: fields.name.trim(), server: fields.server.trim(), baseDn: fields.baseDn.trim(), memberAttribute: fields.memberAttribute.trim(), userTemplate: fields.userTemplate.trim() };
      if (initial) await updateLdap(initial.id, body);
      else await createLdap(body);
      if (!initial) setFields(BLANK);
      markSaved();
      onDone();
    });
  return (
    <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
      <TextField label={t('admin.ldap.name')} value={fields.name} onValue={(name) => set({ name })} maxLength={50} />
      <TextField label={t('admin.ldap.server')} value={fields.server} onValue={(server) => set({ server })} maxLength={512} placeholder="ldaps://ldap.example.org" />
      <TextField label={t('admin.ldap.baseDn')} value={fields.baseDn} onValue={(baseDn) => set({ baseDn })} maxLength={512} placeholder="dc=example,dc=org" />
      <TextField label={t('admin.ldap.memberAttribute')} value={fields.memberAttribute} onValue={(memberAttribute) => set({ memberAttribute })} maxLength={100} />
      <TextField label={t('admin.ldap.userTemplate')} value={fields.userTemplate} onValue={(userTemplate) => set({ userTemplate })} maxLength={512} placeholder="uid={username},ou=people,dc=example,dc=org" />
      <Outcome error={error} />
      <div class="admin-form-foot">
        {onCancel ? (
          <Button variant="ghost" onClick={onCancel}>
            {t('admin.cancel')}
          </Button>
        ) : null}
        <Button ref={submit.ref} variant="primary" icon={initial ? 'check' : 'plus'} onClick={save}>
          {initial ? t('admin.save') : t('admin.ldap.add')}
        </Button>
      </div>
    </form>
  );
}
