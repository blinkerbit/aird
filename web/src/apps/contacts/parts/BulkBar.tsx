// Shown while contacts are ticked: what can be done to all of them at once.
import { Button, IconButton } from '@kit/button';
import { MenuButton } from '@kit/menu';
import { t } from '@shell';
import { openDialog, useContacts } from '../context';
import { countText } from '../format';
import { emailsOf, type Card } from '../model/card';
import type { Sorted } from '../model/sort';
import { cardMenu, deleteWithUndo, emailCards } from '../ops';

export function BulkBar({ visible }: Readonly<{ visible: readonly Sorted<Card>[] }>) {
  const data = useContacts();
  const selected = data.ui.selection.selected.value;
  const cards = visible.filter((entry) => selected.has(entry.item.id)).map((entry) => entry.item);
  const withEmail = cards.filter((card) => emailsOf(card).length > 0);
  const menu = cardMenu(data, cards).filter((entry) => !('id' in entry) || !['email', 'delete'].includes(entry.id));
  return (
    <div class="contacts-bulk" role="toolbar" aria-label={t('contacts.bulk.label')}>
      <IconButton icon="x" label={t('contacts.bulk.clear')} variant="ghost" onClick={() => data.ui.selection.clear()} />
      <span class="contacts-bulk-count" aria-live="polite">
        {countText(selected.size, 'contacts.bulk.countOne', 'contacts.bulk.countMany')}
      </span>
      <span class="contacts-bulk-spacer" />
      <Button size="sm" variant="ghost" icon="mail" disabled={!withEmail.length} onClick={() => emailCards(withEmail)}>
        <span class="contacts-bulk-text">{t('contacts.bulk.email')}</span>
      </Button>
      <Button
        size="sm"
        variant="ghost"
        icon="users"
        onClick={() => openDialog(data.ui, { kind: 'group', groupId: null, memberIds: cards.map((card) => card.id) })}
      >
        <span class="contacts-bulk-text">{t('contacts.bulk.newGroup')}</span>
      </Button>
      <Button
        size="sm"
        variant="ghost"
        icon="download"
        onClick={() => openDialog(data.ui, { kind: 'export', ids: cards.map((card) => card.id) })}
      >
        <span class="contacts-bulk-text">{t('contacts.bulk.export')}</span>
      </Button>
      <Button size="sm" variant="ghost" icon="trash" class="text-fg-error" onClick={() => deleteWithUndo(data, cards)}>
        <span class="contacts-bulk-text">{t('contacts.bulk.delete')}</span>
      </Button>
      <MenuButton entries={menu} label={t('contacts.bulk.more')} icon="more-vertical" size="sm" variant="ghost" />
    </div>
  );
}
