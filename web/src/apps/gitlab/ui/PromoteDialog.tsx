// Post an Aird comment to a GitLab issue (POST /api/gitlab/comments/<id>/promote).
// The old page always picked the newest linked issue without asking; here the
// person picks the issue (or types its number) and sees the note first.
import { useId, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog, type DialogSlot } from '@kit/dialog';
import { RadioGroup, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import { BOARD_IID_MAX, promoteComment, type Comment, type IssueHit } from '../data/api';
import { errorReason } from './errors';

export interface PromoteDialogProps {
  readonly slot: DialogSlot<Comment>;
  readonly comment: Comment;
  /** The comment's file or folder. */
  readonly path: string;
  /** Issues that mention it, newest first. */
  readonly issues: readonly IssueHit[];
}

const OTHER = 'other';

/** The note GitLab gets, as the server writes it (handlers.py GitlabPromoteHandler). */
export function promotedNote(comment: Comment): string {
  return `**Aird comment** on \`${comment.path}\` by ${comment.author}:\n\n${comment.body}`;
}

function firstChoice(comment: Comment, issues: readonly IssueHit[]): string {
  if (comment.issueIid !== null) return String(comment.issueIid);
  return issues[0] ? String(issues[0].iid) : OTHER;
}

export function PromoteDialog({ slot, comment, path, issues }: Readonly<PromoteDialogProps>) {
  const formId = useId();
  const known = issues.some((issue) => issue.iid === comment.issueIid);
  const options = [
    ...(comment.issueIid !== null && !known ? [{ value: String(comment.issueIid), label: t('gitlab.promote.linkedIssue', { iid: comment.issueIid }) }] : []),
    ...issues.map((issue) => ({ value: String(issue.iid), label: `#${issue.iid} ${issue.title}` })),
    { value: OTHER, label: t('gitlab.promote.other') },
  ];
  const [choice, setChoice] = useState(() => firstChoice(comment, issues));
  const [typed, setTyped] = useState('');
  const [typedError, setTypedError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const iid = choice === OTHER ? Number(typed.trim().replace(/^#/, '')) : Number(choice);
  const valid = Number.isInteger(iid) && iid >= 1 && iid <= BOARD_IID_MAX;

  const post = async () => {
    if (!valid) {
      setTypedError(t('gitlab.promote.numberNeeded'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      slot.done(await promoteComment(comment.id, path, iid));
    } catch (failure) {
      setError(t('gitlab.promote.failed', { reason: errorReason(failure) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={slot.open}
      onClose={() => {
        if (!busy) slot.done(null);
      }}
      onClosed={slot.closed}
      title={t('gitlab.promote.title')}
      description={t('gitlab.promote.body')}
      dismissable={!busy}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={() => slot.done(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" type="submit" form={formId} icon="message-square-share" busy={busy}>
            {valid ? t('gitlab.promote.postTo', { iid }) : t('gitlab.promote.post')}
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
          if (!busy) void post();
        }}
      >
        <RadioGroup label={t('gitlab.promote.issue')} options={options} value={choice} onChange={setChoice} />
        {choice === OTHER ? (
          <TextField
            label={t('gitlab.promote.number')}
            inputMode="numeric"
            autoComplete="off"
            placeholder="42"
            value={typed}
            error={typedError}
            onValue={(value) => {
              setTyped(value);
              setTypedError(null);
            }}
          />
        ) : null}
        <div class="gitlab-preview">
          <p class="gitlab-preview-label">{t('gitlab.promote.preview')}</p>
          <pre class="gitlab-preview-text">{promotedNote(comment)}</pre>
        </div>
        {error ? (
          <p class="gitlab-form-error" role="alert">
            <Icon name="circle-alert" size={16} />
            <span>{error}</span>
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
