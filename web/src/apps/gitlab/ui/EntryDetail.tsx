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
import { addComment, deleteComment, editComment, NAMES_LIMIT, NOTE_MAX, readComments, readIssuesFor, type Comment, type Comments, type IssueHit } from '../data/api';
import { noteUrl } from '../data/format';
import { baseName, filesHref, THIS_FOLDER } from '../data/paths';
import { Block, IssueRow, OutLink, When } from './bits';
import { dropDraft, hasDraft, useDraft } from './drafts';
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
  /** A folder; null while the listing can't say (still loading, or it failed). */
  readonly isDir: boolean | null;
  /** Not missing from the folder's listing (false only once the listing loaded without it). */
  readonly known: boolean;
  readonly now: number;
}

interface EntryIssues {
  readonly issues: readonly IssueHit[];
  readonly loading: boolean;
  /** Reading them failed: `error` says why. */
  readonly failed: boolean;
  readonly error: unknown;
  readonly retry: () => Promise<void>;
}

/**
 * The issues that mention this entry: from the folder's answer when that
 * covers the entry, else asked for alone (the folder itself, a name past the
 * first NAMES_LIMIT, a name the listing lacks, or any name when the listing
 * failed).
 */
function useIssues(model: FolderModel, name: string, path: string): EntryIssues {
  const own = name === THIS_FOLDER;
  const listing = model.entries;
  const index = own ? -1 : (listing.data?.findIndex((entry) => entry.name === name) ?? -1);
  // The folder's answer covers the first NAMES_LIMIT names of its listing.
  const listed = index >= 0 && index < NAMES_LIMIT;
  const waiting = !own && listing.data === undefined && listing.status !== 'error';
  const asksAlone = model.ready && !listed && !waiting && (!own || path !== '');
  const alone = useResource(asksAlone ? `issues1|${model.ticketsKey}|${path}` : null, (signal) =>
    own ? readIssuesFor(path, [baseName(path)], signal) : readIssuesFor(model.path, [name], signal),
  );
  const source = listed ? model.issues : alone;
  const failed = source.data === undefined && source.status === 'error';
  return {
    issues: source.data?.byName[own ? baseName(path) : name] ?? [],
    loading: waiting || (source.data === undefined && source.status === 'loading'),
    failed,
    error: failed ? source.error : null,
    retry: retryOf(source),
  };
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

/** Where an edit of a comment waits while it isn't saved. */
const editKey = (id: string) => `edit|${id}`;

function CommentEditor({ comment, onSaved, onCancel }: Readonly<{ comment: Comment; onSaved: (comment: Comment) => void; onCancel: () => void }>) {
  const [draft, change] = useDraft(editKey(comment.id), { text: comment.body, issue: null });
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const body = draft.text.trim();
    const problem = body ? null : t('gitlab.comments.empty');
    const tooLong = body.length > NOTE_MAX ? t('gitlab.comments.tooLong', { max: NOTE_MAX }) : null;
    if (problem ?? tooLong) {
      setError(problem ?? tooLong);
      throw new Error('not saved');
    }
    try {
      const saved = await editComment(comment.id, body);
      dropDraft(editKey(comment.id));
      onSaved(saved);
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
        value={draft.text}
        onValue={(value) => {
          change({ text: value });
          setError(null);
        }}
        error={error}
        rows={3}
        maxRows={12}
      />
      <div class="gitlab-composer-row">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            dropDraft(editKey(comment.id));
            onCancel();
          }}
        >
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
  // An edit left unsaved (another tab, another file) is still open on return.
  const [editing, setEditing] = useState(() => mayEdit && hasDraft(editKey(comment.id)));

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

interface ComposerProps {
  readonly path: string;
  readonly issues: readonly IssueHit[];
  /** The tickets couldn't be read: the comment can't be tied to one. */
  readonly issuesFailed: boolean;
  readonly onPosted: (comment: Comment) => void;
}

function Composer({ path, issues, issuesFailed, onPosted }: ComposerProps) {
  const [draft, change] = useDraft(`comment|${path}`);
  const [error, setError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const body = draft.text;
  // Like before, a new comment belongs to the newest issue that mentions the file, unless the person picks otherwise.
  const picked = draft.issue !== null && (draft.issue === '' || issues.some((hit) => String(hit.iid) === draft.issue)) ? draft.issue : null;
  const tiedTo = picked ?? String(issues[0]?.iid ?? '');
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
      change({ text: '' });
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
          change({ text: value });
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
        {issuesFailed ? <span class="gitlab-quiet gitlab-composer-hint">{t('gitlab.comments.ticketsUnknown')}</span> : null}
        {issues.length ? (
          <Select
            label={t('gitlab.comments.forIssue')}
            size="sm"
            value={tiedTo}
            onChange={(value) => change({ issue: value })}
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

function noIssuesWords(isDir: boolean | null): string {
  if (isDir === null) return t('gitlab.entry.noIssues');
  return isDir ? t('gitlab.entry.noIssuesFolder') : t('gitlab.entry.noIssuesFile');
}

function IssuesBlock({ model, found, isDir }: Readonly<{ model: FolderModel; found: EntryIssues; isDir: boolean | null }>) {
  const issues = found.issues;
  let body;
  if (!model.linked) body = <p class="gitlab-quiet">{t('gitlab.entry.issuesUnlinked')}</p>;
  else if (!model.tokenReady) body = <p class="gitlab-quiet">{t('gitlab.entry.issuesNoToken')}</p>;
  else if (found.failed) {
    body = (
      <div class="gitlab-inline-error" role="alert">
        <Icon name="circle-alert" size={16} />
        <span>{t('gitlab.entry.issuesFailed', { reason: errorReason(found.error) })}</span>
        <Button size="xs" variant="ghost" icon="refresh" onClick={found.retry}>
          {t('core.action.retry')}
        </Button>
      </div>
    );
  } else if (found.loading) body = <Skeleton lines={1} />;
  else if (issues.length === 0) body = <p class="gitlab-quiet">{noIssuesWords(isDir)}</p>;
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
  readonly issuesFailed: boolean;
  readonly path: string;
  readonly me: string;
  /** The person owns the files (on /gitlab, always: it shows their own folders). */
  readonly owner: boolean;
  readonly canPromote: boolean;
  readonly now: number;
  readonly onCountChanged: () => void;
  readonly onPromote: (comment: Comment) => Promise<void>;
}

function CommentsBlock({ comments, issues, issuesFailed, path, me, owner, canPromote, now, onCountChanged, onPromote }: CommentsBlockProps) {
  const data = comments.data;
  const apply = (event: CommentEvent) => {
    // An edit of a deleted comment can't be saved: it mustn't hold reloads back.
    if (event.type === 'deleted') dropDraft(editKey(event.id));
    comments.update((current) => ({ ...current, comments: applyCommentEvent(current.comments, event) }));
  };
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
        issuesFailed={issuesFailed}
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

/** A folder's or a file's icon; while that isn't known, a neutral one. */
function entryIcon(isDir: boolean | null): string {
  if (isDir === null) return 'message-square';
  return isDir ? 'folder' : 'file';
}

export function EntryDetail({ model, actions, name, path, isDir, known, now }: EntryDetailProps) {
  const me = useMe()?.user.username ?? '';
  const phone = useBreakpoint() === 'phone';
  const comments = useResource(`comments|${path}`, (signal) => readComments(path, signal));
  const found = useIssues(model, name, path);
  const issues = found.issues;
  const shownName = name === THIS_FOLDER ? actions.folderName(model.path) : name;

  useLiveComments(path, {
    onEvent: (event) => {
      if (event.type === 'deleted') dropDraft(editKey(event.id));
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
        <Icon name={entryIcon(isDir)} size={20} />
        <h2 class="gitlab-detail-title">{shownName}</h2>
        {known ? (
          <a class="btn btn-ghost btn-sm kit-btn" href={filesHref(path, isDir === true)}>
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
      <IssuesBlock model={model} found={found} isDir={isDir} />
      <CommentsBlock
        comments={comments}
        issues={issues}
        issuesFailed={found.failed}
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
