// The person's own GitLab token (PUT/DELETE /api/gitlab/token). The server
// keeps it encrypted for their account and uses it only for them. Unlike the
// old page's browser-only token (localStorage aird.gitlab.token.<host>, for
// shares), it never stays in the browser.
import { useId, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog, Dialog, type DialogSlot } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import { removeToken, saveToken, TOKEN_MAX } from '../data/api';
import { hostLabel, tokenPageUrl } from '../data/format';
import { OutLink } from './bits';
import { errorReason } from './errors';

export type TokenOutcome = 'saved' | 'removed';

export interface TokenDialogProps {
  readonly slot: DialogSlot<TokenOutcome>;
  /** The folder the page shows (the server checks the person owns it). */
  readonly path: string;
  /** Where the folder's GitLab is, for the "make a token" link. */
  readonly host: string;
  /** A token is there now (theirs, or one the admin set for the server). */
  readonly configured: boolean;
}

export function TokenDialog({ slot, path, host, configured }: Readonly<TokenDialogProps>) {
  const formId = useId();
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const makeUrl = tokenPageUrl(host);

  const save = async () => {
    const value = token.trim();
    setFormError(null);
    if (!value) {
      setError(t('gitlab.token.required'));
      document.querySelector<HTMLInputElement>('[data-gitlab-token]')?.focus();
      return;
    }
    if (value.length > TOKEN_MAX) {
      setError(t('gitlab.token.tooLong'));
      return;
    }
    setBusy('save');
    try {
      await saveToken(path, value);
      slot.done('saved');
    } catch (failure) {
      setFormError(t('gitlab.token.saveFailed', { reason: errorReason(failure) }));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const ok = await confirmDialog({
      title: t('gitlab.token.removeConfirm'),
      body: t('gitlab.token.removeConfirmBody'),
      confirmLabel: t('gitlab.token.remove'),
      danger: true,
    });
    if (!ok) return;
    setBusy('remove');
    setFormError(null);
    try {
      await removeToken(path);
      slot.done('removed');
    } catch (failure) {
      setFormError(t('gitlab.token.removeFailed', { reason: errorReason(failure) }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open={slot.open}
      onClose={() => {
        if (busy === null) slot.done(null);
      }}
      onClosed={slot.closed}
      title={t('gitlab.token.title')}
      size="sm"
      dismissable={!token && busy === null}
      initialFocus="[data-gitlab-token]"
      footer={
        <>
          {configured ? (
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
              {t('gitlab.token.remove')}
            </Button>
          ) : null}
          <Button variant="ghost" disabled={busy !== null} onClick={() => slot.done(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" type="submit" form={formId} icon="check" busy={busy === 'save'} disabled={busy === 'remove'}>
            {t('gitlab.token.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        class="gitlab-form"
        noValidate
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy === null) void save();
        }}
      >
        <p class="text-sm">{t('gitlab.token.why')}</p>
        {makeUrl ? (
          <p class="text-sm">
            <OutLink href={makeUrl}>
              {t('gitlab.token.make', { host: hostLabel(host) })}
              <Icon name="external-link" size={14} class="gitlab-inline-icon" />
            </OutLink>
          </p>
        ) : null}
        <TextField
          data-gitlab-token=""
          label={t('gitlab.token.field')}
          hint={configured ? t('gitlab.token.replaceHint') : t('gitlab.token.fieldHint')}
          type="password"
          autoComplete="new-password"
          spellcheck={false}
          required
          value={token}
          error={error}
          onValue={(value) => {
            setToken(value);
            if (value.trim()) setError(null);
          }}
        />
        <p class="gitlab-form-note">
          <Icon name="lock" size={16} />
          <span>{t('gitlab.token.kept')}</span>
        </p>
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
