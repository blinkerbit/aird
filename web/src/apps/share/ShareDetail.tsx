// One share, opened beside the list: its link and code, its settings (saved
// together with one Save), and its files (each change applies at once, with
// Undo). Editors who aren't the owner see the link and the files only.
import { useEffect, useState } from 'preact/hooks';
import { isEngineError } from '@engine';
import { Button, IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { pickFiles, t } from '@shell';
import type { ShareChange } from './api';
import { revokeShare, shareDetails, updateShare } from './api';
import type { Share } from './model';
import { absoluteUrl, accessFields, baseName, cleanPath, sameList, settingsProblem } from './model';
import { copyCode, copyLink, errorText, formatWhen, shareIcon, shareTitle } from './parts';
import type { FormState } from './ShareForm';
import { expiryOf, formOf, settingsOf, ShareForm } from './ShareForm';
import { dropShare, putShare, timeOf } from './store';

interface Props {
  readonly id: string;
  readonly onClose: () => void;
}

type Load = { readonly state: 'loading' } | { readonly state: 'failed'; readonly error: unknown } | { readonly state: 'ready'; readonly share: Share };

/** The fields of /share/update that differ between the share and the form. */
export function changesOf(share: Share, form: FormState): ShareChange | null {
  const settings = settingsOf(form);
  const fields = accessFields(settings);
  const change: { -readonly [K in keyof ShareChange]: ShareChange[K] } = {};
  if (!sameList(fields.allowed_users, share.viewers)) change.allowed_users = fields.allowed_users;
  if (!sameList(fields.modify_users, share.editors)) change.modify_users = fields.modify_users;
  if (fields.disable_token === share.hasCode) change.disable_token = fields.disable_token;
  if (share.kind !== 'tag' && settings.kind !== share.kind) change.share_type = settings.kind === 'dynamic' ? 'dynamic' : 'static';
  const expires = expiryOf(form);
  const before = share.expires ? timeOf(share.expires) : 0;
  const after = expires ? Date.parse(expires) : 0;
  // A minute either way is the same choice (the form keeps minutes only).
  if (expires !== null && Math.abs(after - before) >= 60_000) change.expiry_date = expires || null;
  if (!sameList(settings.allow, share.allow)) change.allow_list = settings.allow;
  if (!sameList(settings.avoid, share.avoid)) change.avoid_list = settings.avoid;
  return Object.keys(change).length ? change : null;
}

/** Changes to a share's files: applied at once, then Undo puts the old list back. */
async function changePaths(share: Share, change: ShareChange, paths: readonly string[], message: string, after: (share: Share) => void, reload: () => Promise<void>): Promise<void> {
  await updateShare(share.id, change);
  const next = { ...share, paths };
  after(next);
  putShare(next);
  const before = [...share.paths];
  toast({
    message,
    undo: async () => {
      await updateShare(share.id, { paths: before });
      await reload();
    },
  });
}

export function ShareDetail({ id, onClose }: Readonly<Props>) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [form, setForm] = useState<FormState | null>(null);
  const [newCode, setNewCode] = useState<string | null>(null);

  const fetchShare = async (keepForm: boolean) => {
    try {
      const share = await shareDetails(id);
      setLoad({ state: 'ready', share });
      if (!keepForm) setForm(formOf(share));
      putShare(share);
    } catch (failure) {
      setLoad({ state: 'failed', error: failure });
    }
  };

  useEffect(() => {
    setLoad({ state: 'loading' });
    setForm(null);
    setNewCode(null);
    void fetchShare(false);
  }, [id]);

  if (load.state === 'loading') {
    return (
      <div class="share-detail share-detail-center">
        <Spinner label={t('share.loading')} />
      </div>
    );
  }
  if (load.state === 'failed') return <DetailFailed error={load.error} onClose={onClose} onRetry={() => void fetchShare(false)} />;

  const share = load.share;
  const revoke = async () => {
    const ok = await confirmDialog({ title: t('share.revoke.title'), body: t('share.revoke.body'), confirmLabel: t('share.revoke.confirm'), danger: true });
    if (!ok) return;
    await revokeShare(share.id);
    dropShare(share.id);
    onClose();
    toast({ message: t('share.revoke.done'), tone: 'success' });
  };
  const rotate = async () => {
    const ok = await confirmDialog({ title: t('share.code.newTitle'), body: t('share.code.newBody'), confirmLabel: t('share.code.newConfirm') });
    if (!ok) return;
    const reply = await updateShare(share.id, { rotate_token: true });
    setNewCode(reply.code);
    await fetchShare(true);
    toast({ message: t('share.code.newDone'), tone: 'success' });
  };

  return (
    <article class="share-detail" aria-labelledby="share-detail-title">
      <header class="share-detail-head">
        <IconButton icon="arrow-left" variant="ghost" size="sm" label={t('share.detail.back')} onClick={onClose} class="share-detail-back" />
        <Icon name={shareIcon(share)} size={20} />
        <h2 id="share-detail-title" class="share-detail-title">
          {shareTitle(share)}
        </h2>
        {share.isOwner ? (
          <Button variant="danger" size="sm" icon="trash" onClick={revoke}>
            {t('share.action.revoke')}
          </Button>
        ) : null}
      </header>
      <LinkCard share={share} code={newCode ?? share.code} onRotate={rotate} />
      {share.isOwner && form ? (
        <SettingsCard
          share={share}
          form={form}
          onForm={setForm}
          onSaved={async (code) => {
            if (code) setNewCode(code);
            await fetchShare(false);
          }}
        />
      ) : null}
      <FilesCard share={share} onShare={(next) => setLoad({ state: 'ready', share: next })} reload={() => fetchShare(true)} />
    </article>
  );
}

function DetailFailed({ error, onClose, onRetry }: Readonly<{ error: unknown; onClose: () => void; onRetry: () => void }>) {
  const gone = isEngineError(error, 'not_found');
  const refused = isEngineError(error, 'forbidden');
  return (
    <div class="share-detail share-detail-center">
      {gone || refused ? (
        <EmptyState icon="unlink" title={t(gone ? 'share.detail.gone' : 'share.detail.refused')} action={<Button onClick={onClose}>{t('share.detail.back')}</Button>} />
      ) : (
        <ErrorState title={t('share.detail.failed')} onRetry={onRetry} />
      )}
    </div>
  );
}

function Fact({ label, value }: Readonly<{ label: string; value: string | number }>) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}

function LinkCard({ share, code, onRotate }: Readonly<{ share: Share; code: string | null; onRotate: () => Promise<void> }>) {
  return (
    <section class="share-card" aria-label={t('share.detail.link')}>
      <TextField
        label={t('share.detail.link')}
        value={absoluteUrl(share.url)}
        onValue={() => undefined}
        readOnly
        trailing={
          <>
            <IconButton icon="copy" label={t('share.action.copyLink')} size="sm" variant="ghost" onClick={() => copyLink(share)} />
            <IconButton icon="external-link" label={t('share.action.open')} size="sm" variant="ghost" onClick={() => globalThis.open(share.url, '_blank', 'noopener')} />
          </>
        }
      />
      {share.isOwner && code ? (
        <div class="share-code-row">
          <TextField
            label={t('share.detail.code')}
            value={code}
            onValue={() => undefined}
            readOnly
            inputClass="share-code-text"
            trailing={<IconButton icon="copy" label={t('share.action.copyCode')} size="sm" variant="ghost" onClick={() => copyCode(code)} />}
          />
          <Button size="sm" variant="ghost" icon="rotate-ccw" onClick={onRotate}>
            {t('share.code.new')}
          </Button>
        </div>
      ) : null}
      <dl class="share-facts">
        {!share.isOwner && share.owner ? <Fact label={t('share.detail.by')} value={share.owner} /> : null}
        {share.created ? <Fact label={t('share.detail.created')} value={formatWhen(timeOf(share.created))} /> : null}
        {share.downloads === null ? null : <Fact label={t('share.detail.downloads')} value={share.downloads} />}
      </dl>
    </section>
  );
}

interface SettingsProps {
  readonly share: Share;
  readonly form: FormState;
  readonly onForm: (form: FormState) => void;
  readonly onSaved: (code: string | null) => Promise<void>;
}

function SettingsCard({ share, form, onForm, onSaved }: Readonly<SettingsProps>) {
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = changesOf(share, form);
  const settingsKey = settingsProblem(settingsOf(form));

  const save = async () => {
    setTried(true);
    setError(null);
    if (!change || settingsKey) return;
    if (expiryOf(form) === null) {
      setError(t('share.form.needDate'));
      return;
    }
    try {
      const reply = await updateShare(share.id, change);
      await onSaved(reply.code);
      setTried(false);
      toast({ message: t('share.detail.saved'), tone: 'success' });
    } catch (failure) {
      setError(errorText(failure, 'share.detail.saveFailed'));
      throw failure;
    }
  };

  return (
    <section class="share-card" aria-label={t('share.detail.settings')}>
      <h3 class="share-subhead">{t('share.detail.settings')}</h3>
      <ShareForm form={form} onChange={onForm} canBeLive tag={share.kind === 'tag'} problem={settingsKey && tried ? t(settingsKey) : null} />
      {error ? (
        <p class="share-form-problem" role="alert">
          {error}
        </p>
      ) : null}
      <div class="share-save-row">
        <Button variant="ghost" disabled={!change} onClick={() => onForm(formOf(share))}>
          {t('share.detail.discard')}
        </Button>
        <Button variant="primary" disabled={!change} onClick={save}>
          {t('share.detail.save')}
        </Button>
      </div>
    </section>
  );
}

interface FilesProps {
  readonly share: Share;
  readonly onShare: (share: Share) => void;
  readonly reload: () => Promise<void>;
}

function FilesCard({ share, onShare, reload }: Readonly<FilesProps>) {
  const tag = share.kind === 'tag';
  const editable = share.canEditFiles && !tag;

  const addFiles = async () => {
    const picked = await pickFiles({
      title: t('share.files.addTitle'),
      confirmLabel: (count) => t('share.files.addConfirm', { count }),
      folders: true,
    });
    if (!picked?.length) return;
    if (share.kind === 'dynamic' && picked.some((file) => !file.isDir)) {
      toast({ message: t('share.files.liveFoldersOnly'), tone: 'warning' });
      return;
    }
    const added = picked.map((file) => cleanPath(file.path)).filter((path) => path && !share.paths.includes(path));
    if (!added.length) return;
    const paths = [...share.paths, ...added];
    await changePaths(share, { paths }, paths, t('share.files.added', { count: added.length }), onShare, reload);
  };

  const removeFile = async (path: string) => {
    const paths = share.paths.filter((one) => one !== path);
    await changePaths(share, { remove_files: [path] }, paths, t('share.files.removed', { name: baseName(path) }), onShare, reload);
  };

  let body;
  if (tag) body = <p class="share-muted">{t('share.files.tagNote', { tag: share.tag })}</p>;
  else if (!share.paths.length) body = <p class="share-muted">{t('share.files.none')}</p>;
  else {
    body = (
      <ul class="share-pathlist share-pathlist-scroll">
        {share.paths.map((path) => (
          <li key={path} class="share-pathlist-row">
            <Icon name={share.kind === 'dynamic' ? 'folder' : 'file'} size={16} />
            <span class="share-pathlist-name" title={path}>
              {baseName(path)}
            </span>
            <span class="share-pathlist-where">{path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''}</span>
            {editable && share.paths.length > 1 ? <IconButton icon="x" size="xs" variant="ghost" label={t('share.files.remove', { name: baseName(path) })} onClick={() => removeFile(path)} /> : null}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section class="share-card" aria-label={t('share.files.title')}>
      <div class="share-create-files-head">
        <h3 class="share-subhead">{tag ? t('share.files.tagTitle', { tag: share.tag }) : t('share.files.title')}</h3>
        {editable ? (
          <Button size="sm" variant="soft" icon="plus" onClick={addFiles}>
            {t('share.files.add')}
          </Button>
        ) : null}
      </div>
      {body}
    </section>
  );
}
