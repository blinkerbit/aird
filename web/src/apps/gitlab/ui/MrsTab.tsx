// Open merge requests of the folder's code project: the list, and one open
// beside it with its description, pipeline and comments. Comments post to
// GitLab as the token's GitLab user.
import { useState } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { TextArea } from '@kit/field';
import { Icon } from '@kit/icons';
import { Panes, useBreakpoint } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { addMergeRequestNote, NOTE_MAX, readMergeRequest, readMergeRequests, type MergeRequest } from '../data/api';
import { NeedsSetup, OutLink, PlaceLink, When } from './bits';
import { useDraft } from './drafts';
import { errorReason } from './errors';
import type { FolderModel, PageActions } from './model';
import { retryOf, useResource } from './resource';
import { CiStatus } from './Strip';

export interface MergeStatus {
  readonly words: string;
  readonly color: TagColor;
}

const MERGE_STATUS: Readonly<Record<string, { key: string; color: TagColor }>> = {
  mergeable: { key: 'ready', color: 'green' },
  can_be_merged: { key: 'ready', color: 'green' },
  conflict: { key: 'conflict', color: 'red' },
  cannot_be_merged: { key: 'conflict', color: 'red' },
  cannot_be_merged_recheck: { key: 'conflict', color: 'red' },
  broken_status: { key: 'conflict', color: 'red' },
  need_rebase: { key: 'rebase', color: 'amber' },
  ci_must_pass: { key: 'ci', color: 'amber' },
  ci_still_running: { key: 'ci', color: 'amber' },
  discussions_not_resolved: { key: 'threads', color: 'amber' },
  not_approved: { key: 'approval', color: 'amber' },
  requested_changes: { key: 'changes', color: 'amber' },
  blocked_status: { key: 'blocked', color: 'red' },
  merge_request_blocked: { key: 'blocked', color: 'red' },
  checking: { key: 'checking', color: 'neutral' },
  unchecked: { key: 'checking', color: 'neutral' },
  preparing: { key: 'checking', color: 'neutral' },
  approvals_syncing: { key: 'checking', color: 'neutral' },
};

/** Whether it can be merged, in words; null for drafts (they say Draft) and when GitLab didn't say. */
export function mergeStatusOf(mr: MergeRequest): MergeStatus | null {
  const value = mr.mergeStatus.toLowerCase();
  if (!value || value === 'draft_status') return null;
  const known = MERGE_STATUS[value];
  if (known) return { words: t(`gitlab.mrs.merge.${known.key}`), color: known.color };
  return { words: value.replaceAll('_', ' '), color: 'neutral' };
}

function StateChips({ mr }: Readonly<{ mr: MergeRequest }>) {
  const status = mergeStatusOf(mr);
  return (
    <span class="gitlab-chips">
      {mr.draft ? <Chip size="sm" label={t('gitlab.mrs.draft')} /> : null}
      {mr.state && mr.state !== 'opened' ? <Chip size="sm" label={mr.state} /> : null}
      {status ? <Chip size="sm" color={status.color} label={status.words} /> : null}
    </span>
  );
}

function MrRow({ mr, actions, current, push, now }: Readonly<{ mr: MergeRequest; actions: PageActions; current: boolean; push: boolean; now: number }>) {
  return (
    <li class="gitlab-row-wrap" data-open={current ? '' : undefined}>
      <PlaceLink class="gitlab-row gitlab-row-tall" href={actions.href({ mr: mr.iid })} onGo={() => actions.go({ mr: mr.iid }, { push })} current={current}>
        <Icon name="git-pull-request" size={18} class="gitlab-row-icon" />
        <span class="gitlab-row-main">
          <span class="gitlab-row-title">
            <span class="gitlab-ref">!{mr.iid}</span> {mr.title || t('gitlab.mrs.untitled')}
          </span>
          <span class="gitlab-row-meta">
            {mr.author ? <span>{mr.author.name}</span> : null}
            {mr.sourceBranch ? <span>{t('gitlab.mrs.branches', { from: mr.sourceBranch, to: mr.targetBranch || '…' })}</span> : null}
            <When iso={mr.updatedAt} now={now} />
          </span>
          <StateChips mr={mr} />
        </span>
      </PlaceLink>
    </li>
  );
}

/** `draftKey`: where unsent text waits (by project and merge request, so a token change or another tab keeps it). */
function NoteComposer({ draftKey, onPost }: Readonly<{ draftKey: string; onPost: (body: string) => Promise<void> }>) {
  const [draft, change] = useDraft(draftKey);
  const body = draft.text;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const tooLong = body.trim().length > NOTE_MAX;
  const post = async () => {
    const text = body.trim();
    if (!text) {
      setError(t('gitlab.comments.empty'));
      return;
    }
    if (tooLong) return;
    setBusy(true);
    setError(null);
    try {
      await onPost(text);
      change({ text: '' });
    } catch (failure) {
      setError(t('gitlab.mrs.commentFailed', { reason: errorReason(failure) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      class="gitlab-composer"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void post();
      }}
    >
      <TextArea
        label={t('gitlab.mrs.comment')}
        placeholder={t('gitlab.mrs.commentPlaceholder')}
        value={body}
        rows={2}
        maxRows={10}
        error={tooLong ? t('gitlab.comments.tooLong', { max: NOTE_MAX }) : error}
        onValue={(value) => {
          change({ text: value });
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            if (!busy) void post();
          }
        }}
      />
      <div class="gitlab-composer-row">
        <span class="gitlab-quiet gitlab-composer-hint">{t('gitlab.mrs.postsToGitlab')}</span>
        <Button type="submit" size="sm" variant="primary" icon="send" busy={busy} disabled={tooLong}>
          {t('gitlab.mrs.post')}
        </Button>
      </div>
    </form>
  );
}

function MrDetail({ model, actions, iid, now }: Readonly<{ model: FolderModel; actions: PageActions; iid: number; now: number }>) {
  const phone = useBreakpoint() === 'phone';
  const detail = useResource(`mr|${model.linkKey}|${iid}`, (signal) => readMergeRequest(model.path, iid, signal));
  const close = <IconButton icon={phone ? 'arrow-left' : 'x'} label={t('gitlab.mrs.close')} size="sm" onClick={() => actions.go({ mr: null })} />;
  if (detail.data === undefined && detail.status !== 'error') {
    return (
      <article class="gitlab-detail" aria-busy="true">
        <header class="gitlab-detail-header">
          {close}
          <h2 class="gitlab-detail-title">!{iid}</h2>
        </header>
        <Skeleton lines={6} />
      </article>
    );
  }
  if (detail.data === undefined) {
    return (
      <article class="gitlab-detail">
        <header class="gitlab-detail-header">
          {close}
          <h2 class="gitlab-detail-title">!{iid}</h2>
        </header>
        <ErrorState title={t('gitlab.mrs.detailFailed')} body={errorReason(detail.error)} onRetry={detail.reload} />
      </article>
    );
  }
  const { mr, notes } = detail.data;
  const post = async (body: string) => {
    const note = await addMergeRequestNote(model.path, iid, body);
    // Once: a read on its way may bring it too.
    if (note) detail.update((data) => (data.notes.some((item) => item.id === note.id) ? data : { ...data, notes: [...data.notes, note] }));
    else await detail.reload();
    toast({ message: t('gitlab.mrs.commented', { iid }), tone: 'success' });
  };
  return (
    <article class="gitlab-detail" aria-label={`!${mr.iid} ${mr.title}`}>
      <header class="gitlab-detail-header">
        {close}
        <h2 class="gitlab-detail-title">
          <span class="gitlab-ref">!{mr.iid}</span> {mr.title || t('gitlab.mrs.untitled')}
        </h2>
        <OutLink href={mr.webUrl} class="btn btn-ghost btn-sm kit-btn">
          <Icon name="external-link" size={16} />
          <span>{t('gitlab.openOnGitlab')}</span>
        </OutLink>
      </header>
      <div class="gitlab-mr-facts">
        <StateChips mr={mr} />
        {mr.sourceBranch ? (
          <span class="gitlab-quiet">
            <Icon name="git-branch" size={14} /> {t('gitlab.mrs.branches', { from: mr.sourceBranch, to: mr.targetBranch || '…' })}
          </span>
        ) : null}
        <span class="gitlab-quiet">
          {t('gitlab.mrs.pipeline')} {mr.pipelineStatus ? <CiStatus status={mr.pipelineStatus} /> : '—'}
        </span>
        {mr.author ? <span class="gitlab-quiet">{t('gitlab.mrs.by', { name: mr.author.name })}</span> : null}
      </div>
      {mr.description.trim() ? <div class="gitlab-text gitlab-description">{mr.description}</div> : <p class="gitlab-quiet">{t('gitlab.mrs.noDescription')}</p>}
      <section class="gitlab-block" aria-label={t('gitlab.mrs.comments')}>
        <header class="gitlab-block-header">
          <h3 class="gitlab-block-title">{t('gitlab.mrs.commentsCount', { count: notes.length })}</h3>
          <IconButton icon="refresh" label={t('gitlab.mrs.reload')} size="xs" busy={detail.refreshing} onClick={retryOf(detail)} />
        </header>
        {notes.length ? (
          <ol class="gitlab-comments">
            {notes.map((note) => (
              <li key={note.id} class="gitlab-comment">
                <span class="gitlab-initial" aria-hidden="true">
                  {(note.author?.name || '?').slice(0, 1).toUpperCase()}
                </span>
                <div class="gitlab-comment-main">
                  <div class="gitlab-comment-head">
                    <span class="font-medium">{note.author?.name ?? t('gitlab.comments.someone')}</span>
                    <span class="gitlab-quiet">
                      <When iso={note.createdAt} now={now} />
                    </span>
                  </div>
                  <p class="gitlab-text">{note.body}</p>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p class="gitlab-quiet">{t('gitlab.mrs.noComments')}</p>
        )}
        <NoteComposer draftKey={`mr|${model.binding?.host ?? ''}|${model.binding?.codeProject ?? ''}|${iid}`} onPost={post} />
      </section>
    </article>
  );
}

export interface MrsTabProps {
  readonly model: FolderModel;
  readonly actions: PageActions;
  readonly mr: number | null;
  readonly now: number;
}

export function MrsTab({ model, actions, mr, now }: MrsTabProps) {
  const list = useResource(model.ready ? `mrs|${model.linkKey}` : null, (signal) => readMergeRequests(model.path, signal), { freshMs: 60_000 });
  if (!model.ready) {
    return <NeedsSetup what={t('gitlab.mrs.what')} linked={model.linked} canWrite={model.canWrite} onLink={actions.openLink} onToken={actions.openToken} />;
  }
  let body;
  if (list.data === undefined && list.status !== 'error') {
    body = (
      <div class="gitlab-list" role="status" aria-label={t('gitlab.mrs.loading')}>
        <Skeleton lines={5} avatar />
      </div>
    );
  } else if (list.data === undefined) {
    body = (
      <div class="gitlab-list">
        <ErrorState title={t('gitlab.mrs.failed')} body={errorReason(list.error)} onRetry={list.reload} />
      </div>
    );
  } else if (list.data.length === 0) {
    body = (
      <div class="gitlab-list">
        <EmptyState icon="git-merge" title={t('gitlab.mrs.none')} body={t('gitlab.mrs.noneBody', { project: model.binding?.codeProject ?? '' })} />
      </div>
    );
  } else {
    body = (
      <div class="gitlab-list">
        <div class="gitlab-list-head">
          <span class="gitlab-quiet">{t('gitlab.mrs.count', { count: list.data.length })}</span>
          <IconButton icon="refresh" label={t('gitlab.mrs.reloadList')} size="xs" busy={list.refreshing} onClick={retryOf(list)} />
        </div>
        <ul class="gitlab-rows" aria-label={t('gitlab.tab.mrs')}>
          {list.data.map((item) => (
            <MrRow key={item.iid} mr={item} actions={actions} current={item.iid === mr} push={mr === null} now={now} />
          ))}
        </ul>
      </div>
    );
  }
  return (
    <Panes
      class="gitlab-panes"
      list={body}
      detail={mr === null ? null : <MrDetail key={mr} model={model} actions={actions} iid={mr} now={now} />}
      empty={<EmptyState icon="git-pull-request" title={t('gitlab.mrs.pick')} body={t('gitlab.mrs.pickBody')} />}
    />
  );
}
