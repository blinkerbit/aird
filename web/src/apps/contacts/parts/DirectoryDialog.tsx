// Aird's people: find a colleague by name, write to them, or keep them in
// your contacts.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { useBreakpoint } from '@kit/layout';
import { Avatar } from '@kit/avatar';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { t } from '@shell';
import { openDialog, useContacts } from '../context';
import { searchDirectory, type DirectoryUser } from '../data/directory';
import { foldText, newUid } from '../model/card';
import { composeTo } from '../ops';

type Status = 'idle' | 'loading' | 'ready' | 'error';

function useDirectory(text: string, domain: string | null): { users: readonly DirectoryUser[]; status: Status } {
  const [users, setUsers] = useState<readonly DirectoryUser[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  useEffect(() => {
    if (text.trim().length < 2) {
      setUsers([]);
      setStatus('idle');
      return undefined;
    }
    const abort = new AbortController();
    setStatus('loading');
    const timer = setTimeout(() => {
      searchDirectory(text, domain, abort.signal)
        .then((found) => {
          setUsers(found);
          setStatus('ready');
        })
        .catch(() => {
          if (!abort.signal.aborted) setStatus('error');
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [text, domain]);
  return { users, status };
}

function DirectoryRow({ user, saved, onAdd, onOpen }: Readonly<{ user: DirectoryUser; saved: string | null; onAdd: () => void; onOpen: (id: string) => void }>) {
  return (
    <li class="contacts-member">
      <span class="contacts-member-open">
        <Avatar person={{ username: user.username, name: user.displayName, email: user.email ?? undefined }} size={32} label="" />
        <span class="contacts-row-text">
          <span class="contacts-row-name">{user.displayName}</span>
          <span class="contacts-row-sub text-fg-muted">{user.email ?? user.username}</span>
        </span>
      </span>
      {user.email ? (
        <Button size="sm" variant="ghost" icon="mail" onClick={() => composeTo([user.email ?? ''])}>
          {t('contacts.directory.email')}
        </Button>
      ) : null}
      {saved ? (
        <Button size="sm" variant="ghost" icon="contact" onClick={() => onOpen(saved)}>
          {t('contacts.directory.open')}
        </Button>
      ) : (
        <Button size="sm" variant="secondary" icon="user-plus" onClick={onAdd}>
          {t('contacts.directory.add')}
        </Button>
      )}
    </li>
  );
}

export function DirectoryDialog({ onClose }: Readonly<{ onClose: () => void }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const [text, setText] = useState('');
  const { users, status } = useDirectory(text, data.domain);
  const byEmail = new Map<string, string>();
  for (const card of data.cards.cards) for (const email of Object.values(card.emails ?? {})) byEmail.set(foldText(email.address), card.id);

  const add = (user: DirectoryUser) => {
    const [given = '', ...rest] = user.displayName.split(/\s+/u);
    openDialog(data.ui, {
      kind: 'editor',
      cardId: null,
      preset: {
        '@type': 'Card',
        version: '1.0',
        uid: newUid(),
        name: { full: user.displayName, components: [{ kind: 'given', value: given }, ...(rest.length ? [{ kind: 'surname', value: rest.join(' ') }] : [])], isOrdered: true },
        ...(user.email ? { emails: { e1: { address: user.email, contexts: { work: true } } } } : {}),
      },
    });
  };

  return (
    <Dialog open onClose={onClose} title={t('contacts.directory.title')} description={t('contacts.directory.description')} size="md" variant={breakpoint === 'phone' ? 'sheet' : 'dialog'}>
      <div class="contacts-import-options">
        <SearchField label={t('contacts.directory.search')} value={text} onValue={setText} placeholder={t('contacts.directory.placeholder')} autoFocus />
        {status === 'loading' ? <Spinner size="sm" label={t('contacts.directory.searching')} /> : null}
        {status === 'error' ? <ErrorState title={t('contacts.directory.failed')} body={t('contacts.directory.failedBody')} /> : null}
        {status === 'idle' ? <p class="text-sm text-fg-muted">{t('contacts.directory.hint')}</p> : null}
        {status === 'ready' && !users.length ? <EmptyState icon="users" title={t('contacts.directory.none')} body={t('contacts.directory.noneBody', { text })} /> : null}
        {users.length ? (
          <ul class="contacts-members" aria-label={t('contacts.directory.results')} aria-busy={status === 'loading'}>
            {users.map((user) => (
              <DirectoryRow
                key={user.username}
                user={user}
                saved={user.email ? (byEmail.get(foldText(user.email)) ?? null) : null}
                onAdd={() => add(user)}
                onOpen={(id) => {
                  onClose();
                  data.open(id);
                }}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </Dialog>
  );
}
