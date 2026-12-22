// Path rules (the old "Tags" page): a glob gives matching files a tag, and
// policies decide by tag. Rules are kept as before, at /admin/api/abac/tags;
// export and import move them between servers, and a tag can be shared.
import { useEffect, useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, Dialog, promptDialog } from '@kit/dialog';
import { Check, Select, TextField } from '@kit/field';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import {
  createTagRule,
  createTagShare,
  deleteTag,
  deleteTagRule,
  deleteTagRules,
  importTagRules,
  loadTagRules,
  renameTag,
  setTagColor,
  updateTagRule,
  type TagRule,
  type TagRules,
} from '../api';
import { attempt, CopyRow, EngineNote, Outcome, problem, splitNames, toastProblem, useSubmitButton } from '../common';
import { AutoTagsGroup } from './auto-tags';

export function TagsPage() {
  const [data, setData] = useState<TagRules | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const [editing, setEditing] = useState<TagRule | null>(null);
  const [sharing, setSharing] = useState<string | null>(null);
  const load = () => {
    setFailed(false);
    loadTagRules().then((next) => {
      setData(next);
      setPicked(new Set());
    }, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.tags.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={8} />;

  const tags = [...new Set(data.tags.map((rule) => rule.tag))].sort((a, b) => a.localeCompare(b));
  const pick = (id: number, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };

  return (
    <>
      <SettingsGroup title={t('admin.tags.title')} hint={t('admin.tags.hint')} actions={<Transfer data={data} onImported={load} />}>
        <EngineNote />
        {picked.size ? (
          <div class="settings-row admin-bulk">
            <span>{t('admin.tags.picked', { count: picked.size })}</span>
            <Button
              size="sm"
              variant="danger"
              icon="trash"
              onClick={async () => {
                const ok = await confirmDialog({ title: t('admin.tags.deletePickedTitle', { count: picked.size }), confirmLabel: t('admin.delete'), danger: true });
                if (!ok) return;
                await deleteTagRules([...picked]);
                markSaved();
                load();
              }}
              onError={toastProblem}
            >
              {t('admin.tags.deletePicked')}
            </Button>
          </div>
        ) : null}
        {tags.length ? null : <p class="settings-row settings-hint">{t('admin.tags.none')}</p>}
      </SettingsGroup>
      {tags.map((tag) => (
        <TagCard
          key={tag}
          tag={tag}
          color={data.colors[tag] ?? null}
          rules={data.tags.filter((rule) => rule.tag === tag)}
          picked={picked}
          onPick={pick}
          onEdit={setEditing}
          onShare={() => setSharing(tag)}
          onChanged={load}
        />
      ))}
      <NewRule tags={tags} onMade={load} />
      {editing ? (
        <EditRule
          rule={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      ) : null}
      {sharing ? <ShareTag tag={sharing} onClose={() => setSharing(null)} /> : null}
      <AutoTagsGroup />
    </>
  );
}

interface TagCardProps {
  readonly tag: string;
  readonly color: string | null;
  readonly rules: readonly TagRule[];
  readonly picked: ReadonlySet<number>;
  readonly onPick: (id: number, on: boolean) => void;
  readonly onEdit: (rule: TagRule) => void;
  readonly onShare: () => void;
  readonly onChanged: () => void;
}

function TagCard({ tag, color, rules, picked, onPick, onEdit, onShare, onChanged }: Readonly<TagCardProps>) {
  const changeColor = async (next: string) => {
    try {
      await setTagColor(tag, next);
      markSaved();
      onChanged();
    } catch (failure) {
      toastProblem(failure);
    }
  };
  return (
    <SettingsGroup
      title={tag}
      actions={
        <div class="settings-row-actions">
          <label class="admin-color" title={t('admin.tags.color')}>
            <span class="admin-color-swatch" style={color ? { background: color } : undefined} aria-hidden="true" />
            <span class="sr-only">{t('admin.tags.colorOf', { tag })}</span>
            <input type="color" value={color ?? undefined} onChange={(event) => void changeColor(event.currentTarget.value)} />
          </label>
          {color ? <IconButton icon="x" variant="ghost" size="sm" label={t('admin.tags.clearColor')} onClick={() => changeColor('')} /> : null}
          <Button
            size="sm"
            variant="ghost"
            icon="pencil"
            onClick={async () => {
              const next = await promptDialog({
                title: t('admin.tags.renameTitle', { tag }),
                label: t('admin.tags.newName'),
                value: tag,
                confirmLabel: t('admin.tags.rename'),
                validate: (text) => (text.trim() ? null : t('admin.tags.nameRequired')),
              });
              if (!next || next.trim() === tag) return;
              await renameTag(tag, next.trim());
              markSaved();
              onChanged();
            }}
            onError={toastProblem}
          >
            {t('admin.tags.rename')}
          </Button>
          <a class="btn btn-ghost btn-sm kit-btn" href={`/tagged/${encodeURIComponent(tag)}`}>
            {t('admin.tags.browse')}
          </a>
          <Button size="sm" variant="ghost" icon="share" onClick={onShare}>
            {t('admin.tags.share')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon="trash"
            onClick={async () => {
              const ok = await confirmDialog({ title: t('admin.tags.deleteTagTitle', { tag }), body: t('admin.tags.deleteTagBody', { count: rules.length }), confirmLabel: t('admin.delete'), danger: true });
              if (!ok) return;
              await deleteTag(tag);
              markSaved();
              onChanged();
            }}
            onError={toastProblem}
          >
            {t('admin.delete')}
          </Button>
        </div>
      }
    >
      <ul class="settings-list">
        {rules.map((rule) => (
          <li key={rule.id} class="settings-item">
            <Check label={t('admin.tags.pick', { glob: rule.glob_pattern })} checked={picked.has(rule.id)} onChange={(on) => onPick(rule.id, on)} class="admin-pick" />
            <div class="settings-item-main">
              <code>{rule.glob_pattern}</code>
              <span class="settings-item-sub">{[t('admin.tags.priorityIs', { priority: rule.priority }), rule.created_by ?? ''].filter(Boolean).join(' · ')}</span>
            </div>
            <IconButton icon="pencil" variant="ghost" size="sm" label={t('admin.tags.editRule', { glob: rule.glob_pattern })} onClick={() => onEdit(rule)} />
            <IconButton
              icon="trash"
              variant="ghost"
              size="sm"
              label={t('admin.tags.deleteRule', { glob: rule.glob_pattern })}
              onClick={async () => {
                await deleteTagRule(rule.id);
                markSaved();
                onChanged();
              }}
              onError={toastProblem}
            />
          </li>
        ))}
      </ul>
    </SettingsGroup>
  );
}

function NewRule({ tags, onMade }: Readonly<{ tags: readonly string[]; onMade: () => void }>) {
  const [tag, setTag] = useState('');
  const [glob, setGlob] = useState('');
  const [priority, setPriority] = useState('0');
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const make = () =>
    attempt(setError, async () => {
      await createTagRule({ tag: tag.trim(), glob_pattern: glob.trim(), priority: Number(priority) || 0 });
      setGlob('');
      markSaved();
      onMade();
    });
  return (
    <SettingsGroup title={t('admin.tags.newTitle')} hint={t('admin.tags.newHint')}>
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('admin.tags.tag')} value={tag} onValue={setTag} maxLength={64} hint={tags.length ? t('admin.tags.existing', { tags: tags.join(', ') }) : undefined} />
        <TextField label={t('admin.tags.glob')} value={glob} onValue={setGlob} maxLength={512} placeholder="finance/**/*.xlsx" hint={t('admin.tags.globHint')} />
        <TextField label={t('admin.tags.priority')} type="number" value={priority} onValue={setPriority} min={0} max={9999} hint={t('admin.tags.priorityHint')} />
        <Outcome error={error} />
        <div class="admin-form-foot">
          <Button ref={submit.ref} variant="primary" icon="plus" onClick={make} disabled={!tag.trim() || !glob.trim()}>
            {t('admin.tags.add')}
          </Button>
        </div>
      </form>
    </SettingsGroup>
  );
}

function EditRule({ rule, onClose, onSaved }: Readonly<{ rule: TagRule; onClose: () => void; onSaved: () => void }>) {
  const [tag, setTag] = useState(rule.tag);
  const [glob, setGlob] = useState(rule.glob_pattern);
  const [priority, setPriority] = useState(String(rule.priority));
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const save = () =>
    attempt(setError, async () => {
      await updateTagRule(rule.id, { tag: tag.trim(), glob_pattern: glob.trim(), priority: Number(priority) || 0 });
      markSaved();
      onSaved();
    });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('admin.tags.editTitle')}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('admin.cancel')}
          </Button>
          <Button ref={submit.ref} variant="primary" icon="check" onClick={save}>
            {t('admin.save')}
          </Button>
        </>
      }
    >
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('admin.tags.tag')} value={tag} onValue={setTag} maxLength={64} />
        <TextField label={t('admin.tags.glob')} value={glob} onValue={setGlob} maxLength={512} />
        <TextField label={t('admin.tags.priority')} type="number" value={priority} onValue={setPriority} min={0} max={9999} />
      </form>
      <Outcome error={error} />
    </Dialog>
  );
}

const EXPIRY_DAYS = ['0', '1', '7', '30', '90'] as const;
type Expiry = (typeof EXPIRY_DAYS)[number];

function ShareTag({ tag, onClose }: Readonly<{ tag: string; onClose: () => void }>) {
  const [people, setPeople] = useState('');
  const [expiry, setExpiry] = useState<Expiry>('0');
  const [made, setMade] = useState<{ readonly url: string; readonly token: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const share = () =>
    attempt(setError, async () => {
      const days = Number(expiry);
      const until = days ? new Date(Date.now() + days * 86_400_000).toISOString() : null;
      const result = await createTagShare(tag, splitNames(people), until);
      const path = result.url ?? `/shared/${result.share_id ?? result.id ?? ''}`;
      setMade({ url: `${globalThis.location.origin}${path}`, token: result.secret_token ?? null });
      markSaved();
    });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('admin.tags.shareTitle', { tag })}
      description={t('admin.tags.shareHint')}
      footer={
        made ? (
          <Button variant="primary" icon="check" onClick={onClose}>
            {t('admin.done')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('admin.cancel')}
            </Button>
            <Button variant="primary" icon="share" onClick={share}>
              {t('admin.tags.shareMake')}
            </Button>
          </>
        )
      }
    >
      {made ? (
        <>
          <CopyRow label={t('admin.tags.shareLink')} value={made.url} />
          {made.token ? <CopyRow label={t('admin.tags.shareToken')} value={made.token} hint={t('admin.tags.shareTokenHint')} /> : null}
        </>
      ) : (
        <div class="admin-form">
          <TextField label={t('admin.tags.sharePeople')} value={people} onValue={setPeople} hint={t('admin.tags.sharePeopleHint')} />
          <Select<Expiry> label={t('admin.tags.shareExpiry')} value={expiry} onChange={setExpiry} options={EXPIRY_DAYS.map((days) => ({ value: days, label: days === '0' ? t('admin.tags.never') : t('admin.tags.days', { count: Number(days) }) }))} />
        </div>
      )}
      <Outcome error={error} />
    </Dialog>
  );
}

/** Export to a .json file and import one (the old page's buttons). */
function Transfer({ data, onImported }: Readonly<{ data: TagRules; onImported: () => void }>) {
  const file = useRef<HTMLInputElement>(null);
  const exportRules = () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'aird-tags-export.json';
    link.click();
    URL.revokeObjectURL(url);
  };
  const importRules = async (picked: File | undefined) => {
    if (!picked) return;
    try {
      const snapshot = JSON.parse(await picked.text()) as Partial<TagRules>;
      const ok = await confirmDialog({ title: t('admin.tags.importTitle'), body: t('admin.tags.importBody', { count: snapshot.tags?.length ?? 0 }), confirmLabel: t('admin.tags.import') });
      if (!ok) return;
      const result = await importTagRules({ tags: snapshot.tags ?? [], colors: snapshot.colors ?? {} });
      markSaved();
      toast({ message: t('admin.tags.imported', { created: result.created, skipped: result.skipped }), tone: 'success' });
      onImported();
    } catch (failure) {
      toast({ message: failure instanceof SyntaxError ? t('admin.tags.importBad') : problem(failure), tone: 'error' });
    }
  };
  return (
    <div class="settings-row-actions">
      <Button size="sm" variant="ghost" icon="download" onClick={exportRules} disabled={!data.tags.length}>
        {t('admin.tags.export')}
      </Button>
      <Button size="sm" variant="ghost" icon="upload" onClick={() => file.current?.click()}>
        {t('admin.tags.import')}
      </Button>
      <input
        ref={file}
        type="file"
        accept="application/json,.json"
        class="hidden"
        onChange={(event) => {
          const input = event.currentTarget;
          const chosen = input.files?.[0];
          input.value = '';
          void importRules(chosen);
        }}
      />
    </div>
  );
}
