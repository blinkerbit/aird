// Share a folder of Encrypted storage with Aird people, or make a guest link
// (to a whole folder or to some files). Guest links carry their key after
// the #, which never reaches the server; the server keeps only which objects
// the link may fetch, its end date, and whether it was turned off.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import { Select, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { codeOf, listLinks, listMembers, readFolder, revokeLink, type FolderView, type LinkRecord } from './data';
import { ROOT, vaultPath } from './model';
import { LINK_MAX_FILES, linkFileCount, makeLink, shareWith, syncShare, unshareWith, type ShareState } from './share';

export type ShareTarget = { readonly folder: string; readonly linkOnly?: boolean } | { readonly files: readonly string[] };

type Expiry = 'never' | 'day' | 'week' | 'month';
const EXPIRY_MS: Readonly<Record<Expiry, number>> = { never: 0, day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 };

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ message: t('files.linkCopied'), tone: 'success' });
  } catch {
    toast({ message: t('files.linkCopyFailed'), tone: 'error' });
  }
}

const reasonOf = (error: unknown) => t('files.vault.shareFailed', { reason: codeOf(error) || (error instanceof Error ? error.message : '') });

function People({ view }: Readonly<{ view: FolderView }>) {
  const [state, setState] = useState<ShareState | null>(null);
  const [user, setUser] = useState('');
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let live = true;
    listMembers(view.owner, view.folder)
      .then(async ({ members }) => (members.length ? syncShare(view.folder) : { members, waiting: [], sealed: false }))
      .then((found) => live && setState(found))
      .catch((error: unknown) => live && setProblem(reasonOf(error)));
    return () => {
      live = false;
    };
  }, [view.folder]);
  const address = `${location.origin}/files/${vaultPath({ owner: view.owner, folder: view.folder })}`;
  return (
    <section class="vault-share-part" aria-label={t('files.vault.people')}>
      <h3 class="vault-heading">
        <Icon name="users" size={16} /> {t('files.vault.people')}
      </h3>
      <p class="vault-share-hint">{t('files.vault.peopleHint')}</p>
      <form
        class="vault-share-add"
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        <TextField label={t('files.vault.username')} value={user} onValue={setUser} size="sm" />
        <Button
          icon="user-plus"
          variant="primary"
          size="sm"
          disabled={!user.trim()}
          onClick={async () => {
            setProblem('');
            try {
              setState(await shareWith(view.folder, user));
              setUser('');
            } catch (error) {
              setProblem(reasonOf(error));
              throw error;
            }
          }}
        >
          {t('files.vault.add')}
        </Button>
      </form>
      {problem ? <p class="vault-share-problem" role="alert">{problem}</p> : null}
      {state === null && !problem ? <Spinner size="sm" /> : null}
      {state?.members.length ? (
        <ul class="vault-members">
          {state.members.map((member) => (
            <li key={member} class="vault-member">
              <Icon name="user" size={16} />
              <span class="vault-member-name">{member}</span>
              {state.waiting.includes(member) ? <span class="vault-member-note">{t('files.vault.waiting')}</span> : null}
              <Button
                variant="ghost"
                size="xs"
                onClick={async () => {
                  try {
                    setState(await unshareWith(view.folder, member));
                  } catch (error) {
                    setProblem(reasonOf(error));
                    throw error;
                  }
                }}
              >
                {t('files.vault.remove')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {state?.members.length ? (
        <div class="vault-share-address">
          <span>{t('files.vault.sendAddress')}</span>
          <code>{address}</code>
          <Button icon="copy" size="xs" variant="ghost" onClick={() => copy(address)}>
            {t('files.vault.copy')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function Links({ view, files }: Readonly<{ view: FolderView; files: readonly string[] }>) {
  const [expiry, setExpiry] = useState<Expiry>('week');
  const [password, setPassword] = useState('');
  const [made, setMade] = useState<string | null>(null);
  const [links, setLinks] = useState<readonly LinkRecord[]>([]);
  const refresh = () =>
    listLinks(view.folder)
      .then((found) => setLinks(found.filter((link) => !link.revokedAt)))
      .catch(() => undefined);
  useEffect(() => {
    void refresh();
  }, [view.folder]);
  const tooMany = files.length > LINK_MAX_FILES;
  return (
    <section class="vault-share-part" aria-label={t('files.vault.guestLink')}>
      <h3 class="vault-heading">
        <Icon name="link" size={16} /> {t('files.vault.guestLink')}
      </h3>
      <p class="vault-share-hint">{files.length ? t('files.vault.linkFilesHint', { count: files.length }) : t('files.vault.linkFolderHint')}</p>
      {tooMany ? <p class="vault-share-problem">{t('files.vault.linkTooMany', { max: LINK_MAX_FILES })}</p> : null}
      <div class="vault-share-link-form">
        <Select<Expiry>
          label={t('files.vault.expires')}
          size="sm"
          value={expiry}
          onChange={setExpiry}
          options={[
            { value: 'day', label: t('files.vault.expiresDay') },
            { value: 'week', label: t('files.vault.expiresWeek') },
            { value: 'month', label: t('files.vault.expiresMonth') },
            { value: 'never', label: t('files.vault.expiresNever') },
          ]}
        />
        <TextField label={t('files.vault.password')} hint={t('files.vault.passwordHint')} type="password" value={password} onValue={setPassword} size="sm" />
        <Button
          icon="link"
          variant="primary"
          size="sm"
          disabled={tooMany}
          onClick={async () => {
            const link = await makeLink(view, files, { expiresAt: EXPIRY_MS[expiry] ? Date.now() + EXPIRY_MS[expiry] : null, password });
            setMade(link.url);
            setPassword('');
            void refresh();
            await copy(link.url);
          }}
          onError={(error) => toast({ message: reasonOf(error), tone: 'error' })}
        >
          {t('files.vault.makeLink')}
        </Button>
      </div>
      {made ? (
        <div class="vault-share-made">
          <code class="vault-share-url">{made}</code>
          <Button icon="copy" size="xs" variant="ghost" onClick={() => copy(made)}>
            {t('files.vault.copy')}
          </Button>
          <p class="vault-share-hint">{t('files.vault.linkOnce')}</p>
        </div>
      ) : null}
      {links.length ? (
        <ul class="vault-links">
          {links.map((link) => (
            <li key={link.id} class="vault-link">
              <span>
                {link.objects === '*' ? t('files.vault.linkWhole') : t('files.vault.linkSome', { count: linkFileCount(link.objects, view.manifest.entries) })}
                {' · '}
                {link.expiresAt ? t('files.vault.linkUntil', { date: new Date(link.expiresAt).toLocaleDateString() }) : t('files.vault.expiresNever')}
                {' · '}
                {t('files.vault.linkOpens', { count: link.opens })}
              </span>
              <Button
                variant="ghost"
                size="xs"
                onClick={async () => {
                  await revokeLink(link.id);
                  await refresh();
                }}
              >
                {t('files.vault.turnOff')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** The share dialog for a folder of the person's own (`folder`), or for some files of `view`. */
export async function openShareDialog(view: FolderView, target: ShareTarget): Promise<void> {
  const files = 'files' in target ? target.files : [];
  const folderView = 'folder' in target && target.folder !== view.folder ? await readFolder(view.owner, target.folder, { fresh: true }) : view;
  const people = 'folder' in target && !target.linkOnly && folderView.folder !== ROOT;
  const name = files.length === 1 ? (view.manifest.entries[files[0] ?? '']?.name ?? '') : folderView.manifest.name || t('files.vault.title');
  await openDialog<null>((slot) => (
    <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title={t('files.vault.shareTitle', { name })} size="md">
      <div class="vault-share">
        {people ? <People view={folderView} /> : null}
        <Links view={folderView} files={files} />
      </div>
    </Dialog>
  ));
}
