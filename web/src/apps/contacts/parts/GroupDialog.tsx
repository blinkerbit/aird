// New group: a name, the book it lives in, and the people in it.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Select, TextField } from '@kit/field';
import { useBreakpoint } from '@kit/layout';
import { Picker } from '@kit/picker';
import type { SearchHit } from '@contracts/search';
import { t } from '@shell';
import { targetBook, useContacts, writableBooks } from '../context';
import { cardName, primaryEmail, type Card } from '../model/card';
import { newGroup } from '../ops';
import { cardProvider } from './GroupDetail';

function hitFor(account: string, card: Card): SearchHit {
  return { ref: { kind: 'contacts.card', id: card.id, accountId: account, title: cardName(card) }, title: cardName(card), subtitle: primaryEmail(card), icon: 'contact' };
}

export function GroupDialog({ memberIds, onClose }: Readonly<{ memberIds: readonly string[]; onClose: () => void }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const books = writableBooks(data.books.books);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [picked, setBook] = useState('');
  const book = targetBook(data, picked);
  const [members, setMembers] = useState<readonly SearchHit[]>(() =>
    memberIds
      .map((id) => data.cards.byId.get(id))
      .filter((card): card is Card => card !== undefined)
      .map((card) => hitFor(data.account, card)),
  );

  const save = async () => {
    const text = name.trim();
    if (!text) {
      setError(t('contacts.group.nameNeeded'));
      throw new Error('invalid');
    }
    const cards = members.map((hit) => data.cards.byId.get(hit.ref.id)).filter((card): card is Card => card !== undefined);
    const id = await newGroup(data, text, book, cards);
    if (!id) throw new Error('failed');
    onClose();
    data.ui.filter.value = { ...data.ui.filter.value, group: id };
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('contacts.group.newTitle')}
      size="md"
      variant={breakpoint === 'phone' ? 'sheet' : 'dialog'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="check" disabled={!book} onClick={save}>
            {t('contacts.group.create')}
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
        <TextField label={t('contacts.group.name')} value={name} error={error} onValue={setName} autoFocus />
        {books.length > 1 ? <Select label={t('contacts.group.book')} options={books.map((item) => ({ value: item.id, label: item.name }))} value={book} onChange={setBook} /> : null}
        <Picker label={t('contacts.group.members')} providers={[cardProvider(data, new Set(members.map((hit) => hit.ref.id)))]} value={members} onChange={setMembers} multiple placeholder={t('contacts.group.addPlaceholder')} minChars={1} />
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}
