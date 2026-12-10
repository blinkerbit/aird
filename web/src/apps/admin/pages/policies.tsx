// Access policies: permit or deny actions when a condition holds. The first
// enabled policy that matches, highest priority first, decides. Stored as
// before at /admin/api/abac/policies; they only count while the engine is on.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog, Dialog } from '@kit/dialog';
import { Check, RadioGroup, TextArea, TextField } from '@kit/field';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { createPolicy, deletePolicy, loadPolicies, updatePolicy, type Policy, type PolicyFields } from '../api';
import { attempt, EngineNote, Outcome, toastProblem, useSubmitButton } from '../common';

export const POLICY_ACTIONS = [
  '*',
  'file.read',
  'file.list',
  'file.download',
  'file.write',
  'file.delete',
  'file.rename',
  'share.view',
  'share.create',
  'share.revoke',
  'p2p.transfer',
  'favorites.toggle',
  'admin.access',
] as const;
const OPERATORS = ['and', 'or', 'not', 'equals', 'not_equals', 'in', 'tag_present', 'time_between', 'ip_in_cidr', 'attr', 'literal'] as const;
/** Seeded on start: deleting or renaming one brings it back on the next restart. */
const SEEDS = new Set(['default-admin-permit', 'default-user-permit', 'time-gated-pii', 'large-p2p-managed-device']);

const EXAMPLE = JSON.stringify(
  { and: [{ tag_present: 'pii' }, { not: { equals: { left: { attr: 'subject.clearance' }, right: 'pii_authorized' } } }] },
  null,
  2,
);

const fieldsOf = (policy: Policy): PolicyFields => ({
  name: policy.name,
  description: policy.description,
  effect: policy.effect,
  target_actions: policy.target_actions,
  condition: policy.condition,
  priority: policy.priority,
  enabled: policy.enabled,
});

export function PoliciesPage() {
  const [policies, setPolicies] = useState<readonly Policy[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<Policy | 'new' | null>(null);
  const load = () => {
    setFailed(false);
    loadPolicies().then((data) => setPolicies(data.policies), () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.policies.loadFailed')} onRetry={load} />;
  if (!policies) return <Skeleton lines={8} />;

  return (
    <>
      <SettingsGroup
        title={t('admin.policies.title')}
        hint={t('admin.policies.hint')}
        actions={
          <Button size="sm" variant="primary" icon="plus" onClick={() => setEditing('new')}>
            {t('admin.policies.add')}
          </Button>
        }
      >
        <EngineNote />
        <ul class="settings-list">
          {policies.map((policy) => (
            <PolicyRow key={policy.id} policy={policy} onEdit={() => setEditing(policy)} onChanged={load} />
          ))}
        </ul>
        {policies.length ? null : <p class="settings-row settings-hint">{t('admin.policies.none')}</p>}
        <p class="settings-row settings-hint">{t('admin.policies.seedsNote')}</p>
      </SettingsGroup>
      {editing ? (
        <PolicyDialog
          policy={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      ) : null}
    </>
  );
}

function PolicyRow({ policy, onEdit, onChanged }: Readonly<{ policy: Policy; onEdit: () => void; onChanged: () => void }>) {
  const [busy, setBusy] = useState(false);
  const toggle = async (enabled: boolean) => {
    setBusy(true);
    try {
      await updatePolicy(policy.id, { ...fieldsOf(policy), enabled });
      markSaved();
      onChanged();
    } catch (failure) {
      toastProblem(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li class={`settings-item admin-policy${policy.enabled ? '' : ' is-inactive'}`}>
      <Check variant="switch" label={t('admin.policies.enabledOf', { name: policy.name })} checked={policy.enabled} onChange={(on) => void toggle(on)} disabled={busy} class="admin-pick" />
      <div class="settings-item-main">
        <span class="admin-person-name">
          {policy.name}
          <Chip size="sm" label={policy.effect === 'permit' ? t('admin.policies.permit') : t('admin.policies.deny')} color={policy.effect === 'permit' ? 'green' : 'red'} />
          {SEEDS.has(policy.name) ? <Chip size="sm" label={t('admin.policies.seed')} /> : null}
        </span>
        <span class="settings-item-sub">{[t('admin.policies.priorityIs', { priority: policy.priority }), policy.target_actions.join(', ')].join(' · ')}</span>
        {policy.description ? <span class="settings-item-sub">{policy.description}</span> : null}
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
            const ok = await confirmDialog({
              title: t('admin.policies.deleteTitle', { name: policy.name }),
              body: SEEDS.has(policy.name) ? t('admin.policies.deleteSeedBody') : t('admin.policies.deleteBody'),
              confirmLabel: t('admin.delete'),
              danger: true,
            });
            if (!ok) return;
            await deletePolicy(policy.id);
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

/** The condition as typed, checked: a JSON object, or why not. */
function readCondition(text: string): { readonly value: Readonly<Record<string, unknown>> } | { readonly error: string } {
  if (!text.trim()) return { value: {} };
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return { value: value as Record<string, unknown> };
    return { error: t('admin.policies.conditionObject') };
  } catch {
    return { error: t('admin.policies.conditionJson') };
  }
}

function PolicyDialog({ policy, onClose, onSaved }: Readonly<{ policy: Policy | null; onClose: () => void; onSaved: () => void }>) {
  const [name, setName] = useState(policy?.name ?? '');
  const [description, setDescription] = useState(policy?.description ?? '');
  const [effect, setEffect] = useState<'permit' | 'deny'>(policy?.effect ?? 'permit');
  const [actions, setActions] = useState<readonly string[]>(policy?.target_actions ?? []);
  const [priority, setPriority] = useState(String(policy?.priority ?? 100));
  const [enabled, setEnabled] = useState(policy?.enabled ?? true);
  const [condition, setCondition] = useState(policy ? JSON.stringify(policy.condition, null, 2) : '{}');
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const parsed = readCondition(condition);
  const known = [...new Set([...POLICY_ACTIONS, ...actions])];

  const save = () =>
    attempt(setError, async () => {
      if ('error' in parsed) throw new Error(parsed.error);
      const fields: PolicyFields = { name: name.trim(), description: description.trim() || null, effect, target_actions: actions, condition: parsed.value, priority: Number(priority) || 0, enabled };
      if (policy) {
        if (JSON.stringify(fields) !== JSON.stringify(fieldsOf(policy))) await updatePolicy(policy.id, fields);
      } else await createPolicy(fields);
      markSaved();
      toast({ message: t('admin.policies.saved', { name: fields.name }), tone: 'success' });
      onSaved();
    });

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={policy ? t('admin.policies.editTitle', { name: policy.name }) : t('admin.policies.addTitle')}
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('admin.cancel')}
          </Button>
          <Button ref={submit.ref} variant="primary" icon="check" onClick={save} disabled={!name.trim() || !actions.length || 'error' in parsed}>
            {t('admin.save')}
          </Button>
        </>
      }
    >
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('admin.policies.name')} value={name} onValue={setName} maxLength={120} required />
        <TextField label={t('admin.policies.description')} value={description} onValue={setDescription} maxLength={1000} />
        <RadioGroup<'permit' | 'deny'>
          label={t('admin.policies.effect')}
          value={effect}
          onChange={setEffect}
          options={[
            { value: 'permit', label: t('admin.policies.permit'), description: t('admin.policies.permitHint') },
            { value: 'deny', label: t('admin.policies.deny'), description: t('admin.policies.denyHint') },
          ]}
        />
        <TextField label={t('admin.policies.priority')} type="number" value={priority} onValue={setPriority} hint={t('admin.policies.priorityHint')} />
        <fieldset class="admin-checks admin-actions">
          <legend>{t('admin.policies.actions')}</legend>
          {known.map((action) => (
            <Check key={action} size="sm" label={action === '*' ? t('admin.policies.everyAction') : action} checked={actions.includes(action)} onChange={(on) => setActions(on ? [...actions, action] : actions.filter((other) => other !== action))} />
          ))}
        </fieldset>
        <Check variant="switch" label={t('admin.policies.enabled')} checked={enabled} onChange={setEnabled} />
        <TextArea
          label={t('admin.policies.condition')}
          value={condition}
          onValue={setCondition}
          maxRows={14}
          class="admin-code"
          spellcheck={false}
          hint={t('admin.policies.conditionHint')}
          error={'error' in parsed ? parsed.error : null}
        />
        <details class="admin-reference">
          <summary>{t('admin.policies.reference')}</summary>
          <p class="settings-hint">{t('admin.policies.operators', { list: OPERATORS.join(', ') })}</p>
          <p class="settings-hint">{t('admin.policies.attributes')}</p>
          <pre>{EXAMPLE}</pre>
        </details>
      </form>
      <Outcome error={error} />
    </Dialog>
  );
}
