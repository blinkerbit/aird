// Link a folder to GitLab projects: where GitLab is, the code project (CI and
// merge requests), the issues project (issues and the board), the board and
// where the folder sits in the repository. A link applies to its folder and
// every folder inside without one of its own; the nearest one wins. When this
// folder follows a link set further up, the dialog says where, and saving
// here gives this folder a link of its own.
import { useId, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog, Dialog, type DialogSlot } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import { DEFAULT_HOST, removeBinding, saveBinding, type Binding } from '../data/api';
import { checkDraft, draftOf, fieldOfServerError, normalHost, projectFromInput, type BindingDraft, type DraftErrors, type DraftField } from '../data/format';
import { isGitlabError } from '../data/http';
import { errorReason } from './errors';

/** What the dialog did: the link saved here, or that it removed this folder's link. */
export type BindingOutcome = { readonly kind: 'saved'; readonly binding: Binding } | { readonly kind: 'removed' };

export interface BindingDialogProps {
  readonly slot: DialogSlot<BindingOutcome>;
  /** The folder being linked. */
  readonly path: string;
  /** The link in effect here (maybe set on a folder further up). */
  readonly binding: Binding | null;
  /** How people see a folder: "Home" for the top. */
  readonly folderName: (path: string) => string;
  /** Go to the folder that holds the link this folder follows. */
  readonly onGoTo: (path: string) => void;
}

const FIELDS: readonly DraftField[] = ['host', 'codeProject', 'issuesProject', 'boardIid', 'repoPrefix'];

/** A pasted project address names the GitLab it lives on: take it when the host is still the default. */
function hostFromPaste(raw: string): string | null {
  if (!/^https:\/\//i.test(raw.trim())) return null;
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
}

export function BindingDialog({ slot, path, binding, folderName, onGoTo }: Readonly<BindingDialogProps>) {
  const formId = useId();
  const own = binding !== null && binding.folder === path;
  /** The link this folder follows from a folder further up. */
  const above = binding !== null && !own ? binding : null;
  const [draft, setDraft] = useState<BindingDraft>(() => draftOf(binding));
  const [tried, setTried] = useState(false);
  const [serverErrors, setServerErrors] = useState<DraftErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [dirty, setDirty] = useState(false);
  const checked = checkDraft(draft);
  const errors: DraftErrors = tried ? { ...serverErrors, ...checked.errors } : serverErrors;

  const change = (field: DraftField) => (value: string) => {
    setDirty(true);
    setServerErrors((now) => {
      const next = { ...now };
      delete next[field];
      return next;
    });
    setDraft((now) => ({ ...now, [field]: value }));
  };

  const errorText = (field: DraftField): string | null => {
    const key = errors[field];
    if (!key) return null;
    return key.startsWith('server:') ? key.slice('server:'.length) : t(`gitlab.link.error.${key}`);
  };

  const focusFirstError = (found: DraftErrors) => {
    const first = FIELDS.find((field) => found[field]);
    if (first) document.querySelector<HTMLInputElement>(`[data-gitlab-field="${first}"]`)?.focus();
  };

  const save = async () => {
    setTried(true);
    setFormError(null);
    if (Object.keys(checked.errors).length) {
      focusFirstError(checked.errors);
      return;
    }
    setBusy('save');
    try {
      const saved = await saveBinding(path, checked.fields);
      slot.done({ kind: 'saved', binding: saved });
    } catch (error) {
      const field = isGitlabError(error, 'invalid') ? fieldOfServerError(error.detail) : null;
      if (field) {
        setServerErrors({ [field]: `server:${errorReason(error)}` });
        focusFirstError({ [field]: 'x' });
      } else {
        setFormError(t('gitlab.link.saveFailed', { reason: errorReason(error) }));
      }
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const ok = await confirmDialog({
      title: t('gitlab.link.removeConfirm', { folder: folderName(path) }),
      body: t('gitlab.link.removeConfirmBody'),
      confirmLabel: t('gitlab.link.remove'),
      danger: true,
    });
    if (!ok) return;
    setBusy('remove');
    setFormError(null);
    try {
      await removeBinding(path);
      slot.done({ kind: 'removed' });
    } catch (error) {
      setFormError(t('gitlab.link.removeFailed', { reason: errorReason(error) }));
    } finally {
      setBusy(null);
    }
  };

  /** Close without saving (asking first when something was changed), then `next`. */
  const leave = async (next?: () => void) => {
    if (busy) return;
    if (dirty) {
      const ok = await confirmDialog({
        title: t('gitlab.link.discard'),
        confirmLabel: t('gitlab.link.discardYes'),
        cancelLabel: t('gitlab.link.keepEditing'),
        danger: true,
      });
      if (!ok) return;
    }
    slot.done(null);
    next?.();
  };
  const close = () => {
    void leave();
  };

  return (
    <Dialog
      open={slot.open}
      onClose={close}
      onClosed={slot.closed}
      title={own ? t('gitlab.link.editTitle', { folder: folderName(path) }) : t('gitlab.link.newTitle', { folder: folderName(path) })}
      description={t('gitlab.link.scope', { folder: folderName(path) })}
      variant="sheet"
      dismissable={!dirty && busy === null}
      initialFocus={'[data-gitlab-field="codeProject"]'}
      footer={
        <>
          {own ? (
            <Button
              variant="ghost"
              icon="trash"
              class="gitlab-remove-link"
              busy={busy === 'remove'}
              disabled={busy === 'save'}
              onClick={() => {
                void remove();
              }}
            >
              {t('gitlab.link.remove')}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={close} disabled={busy !== null}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" type="submit" form={formId} icon="check" busy={busy === 'save'} disabled={busy === 'remove'}>
            {t('gitlab.link.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        class="gitlab-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (busy === null) void save();
        }}
      >
        {above ? (
          <div class="gitlab-note" role="note">
            <Icon name="info" size={16} />
            <div class="min-w-0 flex-1">
              <p>{t('gitlab.link.inherited', { folder: folderName(above.folder) })}</p>
              <Button
                variant="link"
                size="sm"
                class="gitlab-note-action"
                onClick={() => {
                  void leave(() => onGoTo(above.folder));
                }}
              >
                {t('gitlab.link.goToOwner', { folder: folderName(above.folder) })}
              </Button>
            </div>
          </div>
        ) : null}
        <TextField
          data-gitlab-field="host"
          label={t('gitlab.link.host')}
          hint={t('gitlab.link.hostHint')}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellcheck={false}
          maxLength={256}
          placeholder="https://gitlab.com"
          value={draft.host}
          error={errorText('host')}
          onValue={change('host')}
        />
        <TextField
          data-gitlab-field="codeProject"
          label={t('gitlab.link.code')}
          hint={t('gitlab.link.codeHint')}
          required
          autoComplete="off"
          spellcheck={false}
          placeholder={t('gitlab.link.codePlaceholder')}
          value={draft.codeProject}
          error={errorText('codeProject')}
          onValue={change('codeProject')}
          onBlur={() => {
            const host = hostFromPaste(draft.codeProject);
            const project = projectFromInput(draft.codeProject);
            setDraft((now) => {
              const takeHost = host !== null && normalHost(now.host) === DEFAULT_HOST;
              return { ...now, codeProject: project || now.codeProject, host: takeHost ? host : now.host };
            });
          }}
        />
        <TextField
          data-gitlab-field="issuesProject"
          label={t('gitlab.link.issues')}
          hint={t('gitlab.link.issuesHint')}
          autoComplete="off"
          spellcheck={false}
          placeholder={t('gitlab.link.issuesPlaceholder')}
          value={draft.issuesProject}
          error={errorText('issuesProject')}
          onValue={change('issuesProject')}
          onBlur={() => setDraft((now) => ({ ...now, issuesProject: projectFromInput(now.issuesProject) }))}
        />
        <TextField
          data-gitlab-field="boardIid"
          label={t('gitlab.link.board')}
          hint={t('gitlab.link.boardHint')}
          inputMode="numeric"
          autoComplete="off"
          maxLength={8}
          value={draft.boardIid}
          error={errorText('boardIid')}
          onValue={change('boardIid')}
        />
        <TextField
          data-gitlab-field="repoPrefix"
          label={t('gitlab.link.prefix')}
          hint={t('gitlab.link.prefixHint')}
          autoComplete="off"
          spellcheck={false}
          placeholder={t('gitlab.link.prefixPlaceholder')}
          value={draft.repoPrefix}
          error={errorText('repoPrefix')}
          onValue={change('repoPrefix')}
        />
        {formError ? (
          <p class="gitlab-form-error" role="alert">
            <Icon name="circle-alert" size={16} />
            <span>{formError}</span>
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
