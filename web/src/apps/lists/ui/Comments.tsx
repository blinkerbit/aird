// Planner: the comments on a line, in its details. Oldest first, each with
// who wrote it and when; the author edits or deletes their own, the list's
// owner may delete any. On an end-to-end list the words are sealed on this
// device and opened here (a comment this device can't open says so).
import { useState } from 'preact/hooks';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { TextArea } from '@kit/field';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import type { CommentRecord } from '../data/comments';
import { addComment, commentSpace, deleteComment, editComment, MAX_COMMENT, useComments } from '../data/comments';
import type { ItemRecord, ListRecord } from '../data/model';
import { refusal } from '../data/store';
import { mayComment, roleOf } from '../data/tasks';
import { LOCKED, shown } from '../e2ee/sealed';

function words(listId: string, comment: CommentRecord): string {
  const where = commentSpace(listId, comment.id);
  return shown(where.space, where.field, comment.body);
}

function when(iso: string): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toLocaleString() : '';
}

function Comment({ list, comment, me, onSaved, onGone }: Readonly<{ list: ListRecord; comment: CommentRecord; me: string; onSaved: (comment: CommentRecord) => void; onGone: (id: string) => void }>) {
  const [editing, setEditing] = useState<string | null>(null);
  const text = words(list.id, comment);
  const mine = comment.author.toLowerCase() === me.toLowerCase();
  const mayDelete = mine || roleOf(list, me) === 'owner';
  const locked = text === LOCKED;
  return (
    <li class="lists-comment">
      <Avatar person={{ username: comment.author, name: comment.author }} size={24} label="" />
      <div class="lists-comment-body">
        <p class="lists-comment-head">
          <span class="lists-comment-author">{comment.author}</span>
          <span class="text-xs text-fg-muted">
            {when(comment.createdAt)}
            {comment.editedAt ? ` · ${t('lists.comments.edited')}` : ''}
          </span>
        </p>
        {editing !== null ? (
          <div class="lists-comment-edit">
            <TextArea label={t('lists.comments.editLabel')} hideLabel value={editing} rows={2} onValue={setEditing} />
            <div class="lists-comment-actions">
              <Button
                size="sm"
                variant="primary"
                disabled={!editing.trim()}
                onClick={async () => {
                  onSaved(await editComment(list.id, comment, editing).then((saved) => saved ?? comment));
                  setEditing(null);
                }}
                onError={(error) => toast({ message: refusal(error), tone: 'error' })}
              >
                {t('lists.comments.save')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                {t('lists.comments.cancel')}
              </Button>
            </div>
          </div>
        ) : (
          <p class="lists-comment-text" data-locked={locked ? '' : undefined}>
            {locked ? t('lists.comments.locked') : text || <Spinner size="xs" label={t('lists.comments.opening')} />}
          </p>
        )}
        {editing === null && (mine || mayDelete) ? (
          <div class="lists-comment-actions">
            {mine && !locked ? (
              <Button size="xs" variant="ghost" icon="pencil" onClick={() => setEditing(text)}>
                {t('lists.comments.edit')}
              </Button>
            ) : null}
            {mayDelete ? (
              <Button
                size="xs"
                variant="ghost"
                icon="trash"
                onClick={async () => {
                  if (!(await confirmDialog({ title: t('lists.comments.deleteTitle'), body: t('lists.comments.deleteBody'), confirmLabel: t('lists.comments.delete'), danger: true }))) return;
                  await deleteComment(list.id, comment.id);
                  onGone(comment.id);
                }}
                onError={(error) => toast({ message: refusal(error), tone: 'error' })}
              >
                {t('lists.comments.delete')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

export function Comments({ list, item, me, listTitle }: Readonly<{ list: ListRecord; item: ItemRecord; me: string; listTitle: string }>) {
  const state = useComments(list.id, item.id);
  const [draft, setDraft] = useState('');
  const may = mayComment(list, item, me);
  return (
    <section class="lists-comments" aria-label={t('lists.comments.title')}>
      <h3 class="lists-section-title">{t('lists.comments.title')}</h3>
      {state.status === 'loading' && !state.comments.length ? <Spinner size="sm" label={t('lists.comments.loading')} /> : null}
      {state.status === 'error' ? (
        <p class="text-sm text-fg-error">
          {t('lists.comments.failed')}{' '}
          <Button size="xs" variant="link" onClick={state.reload}>
            {t('lists.comments.retry')}
          </Button>
        </p>
      ) : null}
      {state.status === 'ready' && !state.comments.length ? <p class="text-sm text-fg-muted">{t('lists.comments.none')}</p> : null}
      {state.comments.length ? (
        <ul class="lists-comment-list">
          {state.comments.map((comment) => (
            <Comment key={comment.id} list={list} comment={comment} me={me} onSaved={state.put} onGone={state.drop} />
          ))}
        </ul>
      ) : null}
      {may ? (
        <div class="lists-comment-new">
          <TextArea label={t('lists.comments.add')} placeholder={t('lists.comments.placeholder')} value={draft} rows={2} maxLength={MAX_COMMENT} onValue={setDraft} />
          <Button
            size="sm"
            variant="primary"
            icon="send"
            disabled={!draft.trim()}
            onClick={async () => {
              const made = await addComment({ listId: list.id, listTitle, itemId: item.id }, draft);
              if (made) state.put(made);
              else state.reload();
              setDraft('');
            }}
            onError={(error) => toast({ message: refusal(error), tone: 'error' })}
          >
            {t('lists.comments.send')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
