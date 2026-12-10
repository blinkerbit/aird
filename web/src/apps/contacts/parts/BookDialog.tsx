// Create an address book, or change one: its name, whether new contacts go
// to it, who it is shared with, and deleting it with everything in it.
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, Dialog } from '@kit/dialog';
import { Check, Select, TextField } from '@kit/field';
import { useBreakpoint } from '@kit/layout';
import { toast } from '@kit/toast';
import { isEngineError } from '@engine';
import { t } from '@shell';
import { useContacts, type ContactsData } from '../context';
import { createBook, deleteBook, findPrincipal, principalNames, renameBook, setDefaultBook, shareBook, shareLevel, type AddressBook, type Principal, type ShareLevel } from '../data/books';
import { countText } from '../format';
import { inBook } from '../model/card';

const LEVELS: readonly ShareLevel[] = ['read', 'write', 'manage'];

function levelOptions(): { value: ShareLevel; label: string }[] {
  return LEVELS.map((level) => ({ value: level, label: t(`contacts.share.${level}`) }));
}

function shareError(error: unknown): string {
  if (isEngineError(error) && error.code === 'forbidden') return t('contacts.share.lookupOff');
  return t('contacts.share.failed');
}

function Shares({ data, book }: Readonly<{ data: ContactsData; book: AddressBook }>) {
  const ids = Object.keys(book.shareWith ?? {});
  const [names, setNames] = useState<ReadonlyMap<string, Principal>>(new Map());
  const [email, setEmail] = useState('');
  const [level, setLevel] = useState<ShareLevel>('read');
  const [error, setError] = useState<string | null>(null);
  const key = ids.join(' ');
  useEffect(() => {
    let live = true;
    principalNames(data.account, ids)
      .then((found) => live && setNames(found))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [data.account, key]);

  const change = async (principal: string, next: ShareLevel | null, name: string) => {
    await shareBook(data.account, book.id, principal, next, next ? t('contacts.share.changed', { name }) : t('contacts.share.removed', { name }));
    await data.books.refresh();
  };
  const add = async () => {
    setError(null);
    try {
      const principal = await findPrincipal(data.account, email.trim());
      if (!principal) {
        setError(t('contacts.share.notFound'));
        throw new Error('not found');
      }
      await change(principal.id, level, principal.name);
      toast({ message: t('contacts.share.added', { name: principal.name }), tone: 'success' });
      setEmail('');
    } catch (failure) {
      setError((before) => before ?? shareError(failure));
      throw failure;
    }
  };

  return (
    <fieldset class="contacts-fieldset">
      <legend class="contacts-legend">{t('contacts.share.title')}</legend>
      {ids.length ? (
        <ul class="contacts-shares">
          {ids.map((id) => {
            const name = names.get(id)?.name ?? t('contacts.share.someone', { id });
            const rights = book.shareWith?.[id] ?? {};
            return (
              <li key={id} class="contacts-share">
                <span class="contacts-share-name">{name}</span>
                <Select label={t('contacts.share.levelFor', { name })} hideLabel size="sm" options={levelOptions()} value={shareLevel(rights)} onChange={(next) => void change(id, next, name).catch(() => toast({ message: t('contacts.share.failed'), tone: 'error' }))} />
                <IconButton icon="x" size="sm" variant="ghost" label={t('contacts.share.stop', { name })} onClick={() => change(id, null, name)} />
              </li>
            );
          })}
        </ul>
      ) : (
        <p class="text-sm text-fg-muted">{t('contacts.share.none')}</p>
      )}
      <div class="contacts-entry">
        <TextField label={t('contacts.share.email')} type="email" size="sm" value={email} error={error} onValue={setEmail} class="contacts-entry-value" />
        <Select label={t('contacts.share.level')} size="sm" options={levelOptions()} value={level} onChange={setLevel} />
      </div>
      <Button size="sm" variant="secondary" icon="share" disabled={!email.includes('@')} onClick={add}>
        {t('contacts.share.add')}
      </Button>
    </fieldset>
  );
}

/** Delete a book after asking (it takes its contacts with it). */
export async function removeBook(data: ContactsData, book: AddressBook, onClose?: () => void): Promise<void> {
  const count = data.cards.cards.filter((card) => inBook(card, book.id)).length;
  const sure = await confirmDialog({
    title: t('contacts.book.deleteTitle', { name: book.name }),
    body: count ? countText(count, 'contacts.book.deleteBodyOne', 'contacts.book.deleteBodyMany') : t('contacts.book.deleteEmpty'),
    confirmLabel: t('contacts.book.delete'),
    danger: true,
  });
  if (!sure) return;
  await deleteBook(data.account, book.id, t('contacts.book.deleted', { name: book.name }));
  if (data.ui.filter.value.book === book.id) data.ui.filter.value = { ...data.ui.filter.value, book: null };
  await data.books.refresh();
  toast({ message: t('contacts.book.deleted', { name: book.name }), tone: 'success' });
  onClose?.();
}

export function BookDialog({ bookId, onClose }: Readonly<{ bookId: string | null; onClose: () => void }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const book = bookId ? data.books.books.find((item) => item.id === bookId) : undefined;
  const [name, setName] = useState(book?.name ?? '');
  const [isDefault, setIsDefault] = useState(book?.isDefault ?? false);
  const [error, setError] = useState<string | null>(null);
  const mayChange = !book || book.myRights?.maySetMetadata !== false;

  const save = async () => {
    const text = name.trim();
    if (!text) {
      setError(t('contacts.book.nameNeeded'));
      throw new Error('invalid');
    }
    let id = book?.id ?? null;
    if (!book) id = await createBook(data.account, text, t('contacts.book.created', { name: text }));
    else if (text !== book.name) await renameBook(data.account, book.id, text, t('contacts.book.renamed', { name: text }));
    if (id && isDefault && !book?.isDefault) await setDefaultBook(data.account, id);
    await data.books.refresh();
    toast({ message: book ? t('contacts.book.saved', { name: text }) : t('contacts.book.created', { name: text }), tone: 'success' });
    onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={book ? t('contacts.book.editTitle', { name: book.name }) : t('contacts.book.newTitle')}
      size="md"
      variant={breakpoint === 'phone' ? 'sheet' : 'dialog'}
      footer={
        <>
          {book?.myRights?.mayDelete !== false && book && !book.isDefault ? (
            <Button variant="danger" icon="trash" class="contacts-footer-start" onClick={() => removeBook(data, book, onClose)}>
              {t('contacts.book.delete')}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="check" disabled={!mayChange} onClick={save}>
            {book ? t('contacts.book.save') : t('contacts.book.create')}
          </Button>
        </>
      }
    >
      <form
        class="contacts-import-options"
        onSubmit={(event) => {
          event.preventDefault();
          void save().catch(() => undefined);
        }}
      >
        <TextField label={t('contacts.book.name')} value={name} error={error} disabled={!mayChange} onValue={setName} autoFocus />
        <Check label={t('contacts.book.default')} description={t('contacts.book.defaultHint')} variant="switch" checked={isDefault} disabled={book?.isDefault === true} onChange={setIsDefault} />
        {book && book.myRights?.mayShare !== false ? <Shares data={data} book={book} /> : null}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}
