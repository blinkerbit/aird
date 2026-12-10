// One file's (or folder's) GitLab side: the issues that mention it and the
// Aird comments on it, kept current (see live.ts). People who may write can
// comment (tied to an issue or not), edit and delete their own comments, and
// post a comment to its GitLab issue ("promote").
import { useRef, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, openDialog } from '@kit/dialog';
import { Select, TextArea } from '@kit/field';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t, useMe } from '@shell';
import { addComment, deleteComment, editComment, NOTE_MAX, readComments, readIssuesFor, type Comment, type Comments, type IssueHit } from '../data/api';
import { noteUrl } from '../data/format';
import { baseName, filesHref, THIS_FOLDER } from '../data/paths';
import { Block, IssueRow, OutLink, When } from './bits';
import { errorReason } from './errors';
import { applyCommentEvent, useLiveComments, type CommentEvent } from './live';
import type { FolderModel, PageActions } from './model';
import { PromoteDialog } from './PromoteDialog';
import { retryOf, useResource, type Resource } from './resource';

export interface EntryDetailProps {
  readonly model: FolderModel;
  readonly actions: PageActions;
  /** The entry's name in the folder, or THIS_FOLDER. */
  readonly name: string;
  /** Its full path. */
  readonly path: string;
  readonly isDir: boolean;
  /** It is in the folder's listing (false for a name only the URL has). */
  readonly known: boolean;
  readonly now: number;
}

/** The issues that mention this entry: from the folder's own answer, or asked for alone (the folder itself). */
function useIssues(model: FolderModel, name: string, path: string) {
  const own = name === THIS_FOLDER;
  const alone = useResource(own && model.ready && path !== '' ? `issues1|${model.ticketsKey}|${path}` : null, (signal) => readIssuesFor(path, [baseName(path)], signal));
  if (!own) {
    return { issues: model.issues.data?.byName[name] ?? [], loading: model.ready && model.issues.data === undefined && model.issues.status !== 'error' };
  }
  return { issues: alone.data?.byName[baseName(path)] ?? [], loading: alone.status === 'loading' };
}

/** Which issue a comment is about, and whether it went to GitLab. */
function CommentTags({ comment, issues }: Readonly<{ comment: Comment; issues: readonly IssueHit[] }>) {
  if (comment.issueIid === null) return null;
  if (comment.noteId === null) return <span class="gitlab-tag">{t('gitlab.comments.aboutIssue', { iid: comment.issueIid })}</span>;
  const issue = issues.find((hit) => hit.iid === comment.issueIid);
  const url = issue ? noteUrl(issue.webUrl, comment.noteId) : null;
  const words = t('gitlab.comments.onIssue', { iid: comment.issueIid });
  return (
    <span class="gitlab-tag" data-tone="success">
      <Icon name="check" size={12} />
      {url ? <OutLink href={url}>{words}</OutLink> : words}
    </span>
  );
}

function CommentEditor({ comment, onSaved, onCancel }: Readonly<{ comment: Comment; onSaved: (comment: Comment) => void; onCancel: () => void }>) {
  const [draft, setDraft] = useState(comment.body);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const body = draft.trim();
    const problem = body ? null : t('gitlab.comments.empty');
    const tooLong = body.length > NOTE_MAX ? t('gitlab.comments.tooLong', { max: NOTE_MAX }) : null;
    if (problem ?? tooLong) {
      setError(problem ?? tooLong);
      throw new Error('not saved');
    }
    try {
      onSaved(await editComment(comment.id, body));
    } catch (failure) {
      setError(t('gitlab.comments.editFailed', { reason: errorReason(failure) }));
      throw failure;
    }
  };
  return (
    <form
      class="gitlab-composer"
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      <TextArea
        label={t('gitlab.comments.editLabel')}
        hideLabel
        value={draft}
        onValue={(value) => {
          setDraft(value);
          setError(null);
        }}
        error={error}
        rows={3}
        maxRows={12}
      />
      <div class="gitlab-composer-row">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t('core.action.cancel')}
        </Button>
        <Button size="sm" variant="primary" icon="check" onClick={save}>
          {t('gitlab.comments.save')}
        </Button>
      </div>
    </form>
  );
}

interface CommentViewProps {
  readonly comment: Comment;
  readonly issues: readonly IssueHit[];
  /** May edit it (their own) and delete it (theirs, or on their files). */
  readonly mayEdit: boolean;
  readonly mayDelete: boolean;
  readonly canPromote: boolean;
  readonly now: number;
  readonly onChanged: (comment: Comment) => void;
  readonly onDeleted: (id: string) => void;
  readonly onPromote: (comment: Comment) => Promise<void>;
}

function CommentView({ comment, issues, mayEdit, mayDelete, canPromote, now, onChanged, onDeleted, onPromote }: CommentViewProps) {
  const [editing, setEditing] = useState(false);

  const remove = async () => {
    const ok = await confirmDialog({
      title: t('gitlab.comments.deleteConfirm'),
      body: comment.noteId === null ? undefined : t('gitlab.comments.deleteKeepsNote'),
      confirmLabel: t('gitlab.comments.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteComment(comment.id);
      onDeleted(comment.id);
      toast({ message: t('gitlab.comments.deleted'), tone: 'success' });
    } catch (failure) {
      toast({ message: t('gitlab.comments.deleteFailed', { reason: errorReason(failure) }), tone: 'error' });
    }
  };

  const menu: MenuEntry[] = [
    ...(mayEdit ? [{ id: 'edit', label: t('gitlab.comments.edit'), icon: 'pencil', run: () => setEditing(true) }] : []),
    ...(mayDelete ? [{ id: 'delete', label: t('gitlab.comments.delete'), icon: 'trash', danger: true, run: remove }] : []),
  ];

  return (
    <li class="gitlab-comment">
      <span class="gitlab-initial" aria-hidden="true">
        {(comment.author || '?').slice(0, 1).toUpperCase()}
      </span>
      <div class="gitlab-comment-main">
        <div class="gitlab-comment-head">
          <span class="font-medium">{comment.author || t('gitlab.comments.someone')}</span>
          <span class="gitlab-quiet">
            <When iso={comment.createdAt} now={now} />
          </span>
          {comment.editedAt ? <span class="gitlab-quiet">{t('gitlab.comments.edited')}</span> : null}
          <CommentTags comment={comment} issues={issues} />
          {menu.length && !editing ? (
            <span class="gitlab-comment-menu">
              <MenuButton entries={menu} label={t('gitlab.comments.actions')} size="xs" variant="ghost" />
            </span>
          ) : null}
        </div>
        {editing ? (
          <CommentEditor
            comment={comment}
            onCancel={() => setEditing(false)}
            onSaved={(next) => {
              setEditing(false);
              onChanged(next);
            }}
          />
        ) : (
          <p class="gitlab-text">{comment.body}</p>
        )}
        {canPromote && comment.noteId === null && !editing ? (
          <div>
            <Button
              size="xs"
              variant="ghost"
              icon="message-square-share"
              onClick={() => {
                void onPromote(comment);
              }}
            >
              {t('gitlab.comments.promote')}
            </Button>
          </div>
        ) : null}
      </div>
    </li>
  );
}

function Composer({ path, issues, onPosted }: Readonly<{ path: string; issues: readonly IssueHit[]; onPosted: (comment: Comment) => void }>) {
  const [body, setBody] = useState('');
  const [issue, setIssue] = useState<string>('');
  const [chosen, setChosen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  // Like before, a new comment belongs to the newest issue that mentions the file, unless the person picks otherwise.
  const tiedTo = chosen ? issue : String(issues[0]?.iid ?? '');
  const length = body.trim().length;
  const tooLong = length > NOTE_MAX;

  const post = async () => {
    const text = body.trim();
    if (!text) {
      setError(t('gitlab.comments.empty'));
      area.current?.focus();
      return;
    }
    if (tooLong) return;
    setPosting(true);
    setError(null);
    try {
      const comment = await addComment(path, text, tiedTo ? Number(tiedTo) : null);
      setBody('');
      onPosted(comment);
    } catch (failure) {
      setError(t('gitlab.comments.postFailed', { reason: errorReason(failure) }));
    } finally {
      setPosting(false);
    }
  };

  return (
    <form
      class="gitlab-composer"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!posting) void post();
      }}
    >
      <TextArea
        ref={area}
        label={t('gitlab.comments.new')}
        placeholder={t('gitlab.comments.placeholder')}
        value={body}
        rows={3}
        maxRows={10}
        error={tooLong ? t('gitlab.comments.tooLong', { max: NOTE_MAX }) : error}
        onValue={(value) => {
          setBody(value);
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            if (!posting) void post();
          }
        }}
      />
      <div class="gitlab-composer-row">
        {issues.length ? (
          <Select
            label={t('gitlab.comments.forIssue')}
            size="sm"
            value={tiedTo}
            onChange={(value) => {
              setChosen(true);
              setIssue(value);
            }}
            options={[{ value: '', label: t('gitlab.comments.noIssue') }, ...issues.map((hit) => ({ value: String(hit.iid), label: `#${hit.iid} ${hit.title}` }))]}
            class="gitlab-composer-issue"
          />
        ) : null}
        <span class={tooLong ? 'gitlab-counter gitlab-counter-over' : 'gitlab-counter'} aria-live="polite">
          {length > NOTE_MAX - 500 ? t('gitlab.comments.left', { count: NOTE_MAX - length }) : ''}
        </span>
        <Button type="submit" size="sm" variant="primary" icon="send" busy={posting} disabled={tooLong}>
          {t('gitlab.comments.post')}
        </Button>
      </div>
    </form>
  );
}

function IssuesBlock({ model, issues, loading, isDir }: Readonly<{ model: FolderModel; issues: readonly IssueHit[]; loading: boolean; isDir: boolean }>) {
  let body;
  if (!model.linked) body = <p class="gitlab-quiet">{t('gitlab.entry.issuesUnlinked')}</p>;
  else if (!model.tokenReady) body = <p class="gitlab-quiet">{t('gitlab.entry.issuesNoToken')}</p>;
  else if (loading) body = <Skeleton lines={1} />;
  else if (issues.length === 0) body = <p class="gitlab-quiet">{isDir ? t('gitlab.entry.noIssuesFolder') : t('gitlab.entry.noIssuesFile')}</p>;
  else {
    body = (
      <>
        <ul class="gitlab-issues">
          {issues.map((issue) => (
            <IssueRow key={issue.iid} issue={issue} showPaths />
          ))}
        </ul>
        <p class="gitlab-footnote">{t('gitlab.entry.matchedByName')}</p>
      </>
    );
  }
  return <Block title={t('gitlab.entry.issues')}>{body}</Block>;
}

interface CommentsBlockProps {
  readonly comments: Resource<Comments>;
  readonly issues: readonly IssueHit[];
  readonly path: string;
  readonly me: string;
  /** The person owns the files (on /gitlab, always: it shows their own folders). */
  readonly owner: boolean;
  readonly canPromote: boolean;
  readonly now: number;
  readonly onCountChanged: () => void;
  readonly onPromote: (comment: Comment) => Promise<void>;
}

function CommentsBlock({ comments, issues, path, me, owner, canPromote, now, onCountChanged, onPromote }: CommentsBlockProps) {
  const data = comments.data;
  const apply = (event: CommentEvent) => comments.update((current) => ({ ...current, comments: applyCommentEvent(current.comments, event) }));
  let list;
  if (data === undefined && comments.status !== 'error') list = <Skeleton lines={3} avatar />;
  else if (data === undefined) list = <ErrorState title={t('gitlab.comments.failed')} body={errorReason(comments.error)} onRetry={comments.reload} />;
  else if (data.comments.length === 0) list = <p class="gitlab-quiet">{t('gitlab.comments.none')}</p>;
  else {
    list = (
      <ol class="gitlab-comments">
        {data.comments.map((comment) => (
          <CommentView
            key={comment.id}
            comment={comment}
            issues={issues}
            mayEdit={data.canWrite && comment.author === me}
            mayDelete={data.canWrite && (comment.author === me || owner)}
            canPromote={canPromote && data.canWrite}
            now={now}
            onChanged={(next) => apply({ type: 'updated', comment: next })}
            onDeleted={(id) => {
              apply({ type: 'deleted', id });
              onCountChanged();
            }}
            onPromote={onPromote}
          />
        ))}
      </ol>
    );
  }
  let after = null;
  if (data?.canWrite) {
    after = (
      <Composer
        path={path}
        issues={issues}
        onPosted={(comment) => {
          apply({ type: 'created', comment });
          onCountChanged();
        }}
      />
    );
  } else if (data) {
    after = <p class="gitlab-quiet">{t('gitlab.comments.readOnly')}</p>;
  }
  return (
    <Block
      title={t('gitlab.entry.comments')}
      actions={data ? <IconButton icon="refresh" label={t('gitlab.comments.reload')} size="xs" busy={comments.refreshing} onClick={retryOf(comments)} /> : null}
    >
      {list}
      {after}
    </Block>
  );
}

export function EntryDetail({ model, actions, name, path, isDir, known, now }: EntryDetailProps) {
  const me = useMe()?.user.username ?? '';
  const phone = useBreakpoint() === 'phone';
  const comments = useResource(`comments|${path}`, (signal) => readComments(path, signal));
  const { issues, loading } = useIssues(model, name, path);
  const shownName = name === THIS_FOLDER ? actions.folderName(model.path) : name;

  useLiveComments(path, {
    onEvent: (event) => {
      comments.update((data) => ({ ...data, comments: applyCommentEvent(data.comments, event) }));
      actions.countsChanged();
    },
    onResync: () => {
      void comments.reload();
    },
  });

  const promote = async (comment: Comment) => {
    const done = await openDialog<Comment>((slot) => <PromoteDialog slot={slot} comment={comment} path={path} issues={issues} />);
    if (!done) return;
    comments.update((data) => ({ ...data, comments: applyCommentEvent(data.comments, { type: 'updated', comment: done }) }));
    const issue = issues.find((hit) => hit.iid === done.issueIid);
    const url = issue && done.noteId !== null ? noteUrl(issue.webUrl, done.noteId) : null;
    const view = url
      ? {
          label: t('gitlab.promote.view'),
          run: () => {
            globalThis.open(url, '_blank', 'noopener');
          },
        }
      : undefined;
    toast({ message: t('gitlab.promote.done', { iid: done.issueIid ?? '' }), tone: 'success', action: view });
  };

  return (
    <article class="gitlab-detail" aria-label={shownName}>
      <header class="gitlab-detail-header">
        <IconButton icon={phone ? 'arrow-left' : 'x'} label={t('gitlab.entry.close')} size="sm" onClick={() => actions.go({ open: null })} />
        <Icon name={isDir ? 'folder' : 'file'} size={20} />
        <h2 class="gitlab-detail-title">{shownName}</h2>
        {known ? (
          <a class="btn btn-ghost btn-sm kit-btn" href={filesHref(path, isDir)}>
            <Icon name="folder-open" size={16} />
            <span>{t('gitlab.entry.openInFiles')}</span>
          </a>
        ) : null}
      </header>
      {known ? null : (
        <p class="gitlab-note" role="note">
          <Icon name="info" size={16} />
          <span>{t('gitlab.entry.notInFolder')}</span>
        </p>
      )}
      <IssuesBlock model={model} issues={issues} loading={loading} isDir={isDir} />
      <CommentsBlock
        comments={comments}
        issues={issues}
        path={path}
        me={me}
        owner={model.status.data?.isSelf ?? false}
        canPromote={model.ready}
        now={now}
        onCountChanged={actions.countsChanged}
        onPromote={promote}
      />
    </article>
  );
}
