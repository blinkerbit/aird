// Making a share: what to share, who can open it, and the link once made.
// Opened by "New share" on /share, by the share.create action (Files'
// "Share…") and by the old Files page's Share buttons (airdShareCreatePrefill).
import { useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import type { DialogSlot } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { navigate, pickFiles, t } from '@shell';
import type { Created } from './api';
import { createShare } from './api';
import { registerShareIcons } from './icons';
import type { Share } from './model';
import { absoluteUrl, accessFields, baseName, cleanPath, settingsProblem } from './model';
import { copyCode, copyText, errorText } from './parts';
import type { FormState } from './ShareForm';
import { expiryOf, newForm, settingsOf, ShareForm } from './ShareForm';
import { putShare, shares } from './store';

/** Something to share: a path in Files, and whether it is a folder (null: not known). */
export interface Shareable {
  readonly path: string;
  readonly isDir: boolean | null;
}

interface Props {
  readonly slot: DialogSlot<Created>;
  readonly initial: readonly Shareable[];
}

function merge(list: readonly Shareable[], more: readonly Shareable[]): Shareable[] {
  const seen = new Map(list.map((item) => [item.path, item]));
  for (const item of more) if (item.path && !seen.has(item.path)) seen.set(item.path, item);
  return [...seen.values()];
}

function CreateView({ slot, initial }: Readonly<Props>) {
  const [items, setItems] = useState<readonly Shareable[]>(() => merge([], initial.map((item) => ({ ...item, path: cleanPath(item.path) }))));
  const [form, setForm] = useState<FormState>(newForm);
  const [made, setMade] = useState<Created | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const canBeLive = items.length > 0 && items.every((item) => item.isDir === true);
  const settings = settingsOf(form);
  const problemKey = settingsProblem(settings);
  const problem = problemKey && tried ? t(problemKey) : null;

  const add = async () => {
    const picked = await pickFiles({
      title: t('share.create.pickTitle'),
      confirmLabel: (count) => t('share.create.pickConfirm', { count }),
      folders: true,
    });
    if (picked?.length) setItems((now) => merge(now, picked.map((file) => ({ path: cleanPath(file.path), isDir: file.isDir }))));
  };

  const create = async () => {
    setTried(true);
    setError(null);
    if (!items.length) {
      setError(t('share.create.nothing'));
      return;
    }
    if (problemKey) return;
    const expires = expiryOf(form);
    if (expires === null) {
      setError(t('share.form.needDate'));
      return;
    }
    if (expires && Date.parse(expires) <= Date.now()) {
      setError(t('share.form.pastDate'));
      return;
    }
    const live = form.live && canBeLive;
    try {
      const created = await createShare({
        paths: items.map((item) => item.path),
        share_type: live ? 'dynamic' : 'static',
        ...accessFields(settings),
        expiry_date: expires || null,
        allow_list: settings.allow,
        avoid_list: settings.avoid,
      });
      setMade(created);
      if (shares.value) {
        const share: Share = {
          id: created.id,
          created: new Date().toISOString(),
          owner: '',
          paths: items.map((item) => item.path),
          viewers: accessFields(settings).allowed_users,
          editors: accessFields(settings).modify_users,
          code: created.code,
          hasCode: created.code !== null,
          kind: live ? 'dynamic' : 'static',
          tag: '',
          allow: settings.allow,
          avoid: settings.avoid,
          expires,
          downloads: 0,
          isOwner: true,
          canEditFiles: true,
          url: created.url,
        };
        putShare(share);
      }
    } catch (failure) {
      setError(errorText(failure, 'share.create.failed'));
      throw failure;
    }
  };

  if (made) {
    const link = absoluteUrl(made.url);
    return (
      <Dialog
        open={slot.open}
        onClose={() => slot.done(made)}
        onClosed={slot.closed}
        title={t('share.created.title')}
        size="md"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                slot.done(made);
                navigate(`/share?id=${encodeURIComponent(made.id)}`);
              }}
            >
              {t('share.created.manage')}
            </Button>
            <Button variant="primary" onClick={() => slot.done(made)}>
              {t('share.created.done')}
            </Button>
          </>
        }
      >
        <div class="share-made" data-testid="share-made">
          <p class="share-made-lead">
            <Icon name="circle-check" size={18} />
            <span>{made.code ? t('share.created.leadCode') : t('share.created.lead')}</span>
          </p>
          <TextField
            label={t('share.detail.link')}
            value={link}
            onValue={() => undefined}
            readOnly
            trailing={<IconButton icon="copy" label={t('share.action.copyLink')} size="sm" variant="ghost" onClick={() => copyText(link, 'share.copy.link')} />}
          />
          {made.code ? (
            <TextField
              label={t('share.detail.code')}
              value={made.code}
              onValue={() => undefined}
              readOnly
              inputClass="share-code-text"
              trailing={<IconButton icon="copy" label={t('share.action.copyCode')} size="sm" variant="ghost" onClick={() => copyCode(made.code ?? '')} />}
            />
          ) : null}
          <div class="share-made-actions">
            <Button icon="copy" variant="soft" onClick={() => copyText(made.code ? t('share.created.together', { link, code: made.code }) : link, 'share.copy.link')}>
              {made.code ? t('share.created.copyBoth') : t('share.action.copyLink')}
            </Button>
            <Button icon="external-link" variant="ghost" onClick={() => globalThis.open(made.url, '_blank', 'noopener')}>
              {t('share.action.open')}
            </Button>
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={t('share.create.title')}
      size="lg"
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" onClick={() => slot.done(null)}>
            {t('share.cancel')}
          </Button>
          <Button variant="primary" icon="link" onClick={create} disabled={!items.length}>
            {t('share.create.submit')}
          </Button>
        </>
      }
    >
      <div class="share-create">
        <section class="share-create-files" aria-label={t('share.create.files')}>
          <div class="share-create-files-head">
            <h3 class="share-subhead">{t('share.create.files')}</h3>
            <Button size="sm" variant="soft" icon="plus" onClick={add}>
              {t('share.create.add')}
            </Button>
          </div>
          {items.length ? (
            <ul class="share-pathlist">
              {items.map((item) => (
                <li key={item.path} class="share-pathlist-row">
                  <Icon name={item.isDir ? 'folder' : 'file'} size={16} />
                  <span class="share-pathlist-name" title={item.path}>
                    {baseName(item.path)}
                  </span>
                  <span class="share-pathlist-where">{item.path.includes('/') ? item.path.slice(0, item.path.lastIndexOf('/')) : ''}</span>
                  <IconButton
                    icon="x"
                    size="xs"
                    variant="ghost"
                    label={t('share.create.remove', { name: baseName(item.path) })}
                    onClick={() => setItems((now) => now.filter((one) => one.path !== item.path))}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p class="share-muted">{t('share.create.empty')}</p>
          )}
        </section>
        <ShareForm form={form} onChange={setForm} canBeLive={canBeLive} problem={problem} />
        {error ? (
          <p class="share-form-problem" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/** Open the share dialog on these files and folders; resolves with the new share, or null. */
export function openCreateDialog(initial: readonly Shareable[] = []): Promise<Created | null> {
  registerShareIcons();
  return openDialog<Created>((slot) => <CreateView slot={slot} initial={initial} />);
}
