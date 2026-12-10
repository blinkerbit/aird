// A group: its members, adding and removing them, and mail to everyone in it.
import { useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { Picker } from '@kit/picker';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { t } from '@shell';
import { useContacts, type ContactsData } from '../context';
import { patchCards } from '../data/changes';
import { countText } from '../format';
import { cardName, foldText, isGroup, primaryEmail, searchText, type Card } from '../model/card';
import { addToGroup, deleteWithUndo, emailCards, removeFromGroup } from '../ops';
import { membersOf } from '../visible';
import { CardAvatar } from './CardAvatar';

/** Contacts as picker results, for choosing members. */
export function cardProvider(data: ContactsData, exclude: ReadonlySet<string>): SearchProvider {
  return {
    id: 'contacts-local',
    section: 'contacts',
    label: 'contacts.title',
    search: (_query, text, { limit }) => {
      const words = foldText(text).split(/\s+/u).filter(Boolean);
      const hits: SearchHit[] = [];
      for (const card of data.cards.cards) {
        if (isGroup(card) || exclude.has(card.id)) continue;
        const haystack = searchText(card);
        if (!words.every((word) => haystack.includes(word))) continue;
        hits.push({ ref: { kind: 'contacts.card', id: card.id, accountId: data.account, title: cardName(card) }, title: cardName(card), subtitle: primaryEmail(card), icon: 'contact' });
        if (hits.length >= limit) break;
      }
      return Promise.resolve(hits);
    },
  };
}

async function rename(data: ContactsData, group: Card): Promise<void> {
  const name = await promptDialog({
    title: t('contacts.group.renameTitle'),
    label: t('contacts.group.name'),
    value: cardName(group),
    confirmLabel: t('contacts.group.rename'),
    validate: (text) => (text.trim() ? null : t('contacts.group.nameNeeded')),
  });
  if (!name?.trim() || name.trim() === cardName(group)) return;
  const handle = patchCards(data.account, { [group.id]: { 'name/full': name.trim() } }, t('contacts.group.renamed'));
  if (!group.name) patchCards(data.account, { [group.id]: { name: { full: name.trim() } } }, t('contacts.group.renamed'));
  toast({ message: t('contacts.group.renamed'), undo: handle ? () => handle.undo() : undefined });
}

function AddMembers({ group, members }: Readonly<{ group: Card; members: readonly Card[] }>) {
  const data = useContacts();
  const [picked, setPicked] = useState<readonly SearchHit[]>([]);
  const exclude = new Set(members.map((card) => card.id));
  const add = async () => {
    const cards = picked.map((hit) => data.cards.byId.get(hit.ref.id)).filter((card): card is Card => card !== undefined);
    await addToGroup(data, group, cards);
    setPicked([]);
  };
  return (
    <div class="contacts-add-members">
      <Picker label={t('contacts.group.addMembers')} providers={[cardProvider(data, exclude)]} value={picked} onChange={setPicked} multiple placeholder={t('contacts.group.addPlaceholder')} minChars={1} />
      <Button variant="secondary" icon="user-plus" disabled={!picked.length} onClick={add}>
        {t('contacts.group.add')}
      </Button>
    </div>
  );
}

export function GroupDetail({ group }: Readonly<{ group: Card }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const members = membersOf(group, data.cards.byUid, data.cards.byId);
  const withEmail = members.filter((card) => primaryEmail(card));
  return (
    <article class="contacts-detail" aria-label={cardName(group)}>
      <header class="contacts-detail-header">
        {breakpoint === 'phone' ? <IconButton icon="arrow-left" label={t('contacts.detail.back')} variant="ghost" class="contacts-back" onClick={() => data.open(null)} /> : null}
        <div class="contacts-detail-photo">
          <CardAvatar card={group} size={88} />
        </div>
        <div class="contacts-detail-names">
          <h2 class="contacts-detail-name">{cardName(group) || t('contacts.group.untitled')}</h2>
          <p class="text-fg-muted">{countText(members.length, 'contacts.group.membersOne', 'contacts.group.membersMany')}</p>
        </div>
        <div class="contacts-detail-actions" role="group" aria-label={t('contacts.detail.actions')}>
          <Button variant="primary" icon="mail" disabled={!withEmail.length} onClick={() => emailCards(withEmail)}>
            {t('contacts.group.emailAll')}
          </Button>
          <IconButton icon="pencil" label={t('contacts.group.rename')} variant="ghost" onClick={() => rename(data, group)} />
          <IconButton
            icon="trash"
            label={t('contacts.group.delete')}
            variant="ghost"
            onClick={async () => {
              data.open(null);
              await deleteWithUndo(data, [group]);
            }}
          />
        </div>
      </header>
      <div class="contacts-detail-body">
        <AddMembers group={group} members={members} />
        {members.length ? (
          <ul class="contacts-members" aria-label={t('contacts.group.members')}>
            {members.map((card) => (
              <li key={card.id} class="contacts-member">
                <button type="button" class="contacts-member-open" onClick={() => data.open(card.id)}>
                  <CardAvatar card={card} size={32} />
                  <span class="contacts-row-text">
                    <span class="contacts-row-name">{cardName(card)}</span>
                    <span class="contacts-row-sub text-fg-muted">{primaryEmail(card)}</span>
                  </span>
                </button>
                <IconButton icon="x" size="sm" variant="ghost" label={t('contacts.group.removeMember', { name: cardName(card) })} onClick={() => removeFromGroup(data, group, [card])} />
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon="users" title={t('contacts.group.empty')} body={t('contacts.group.emptyBody')} />
        )}
        <p class="contacts-hint text-fg-muted text-sm">
          <Icon name="info" size={14} />
          <span>{t('contacts.group.hint')}</span>
        </p>
      </div>
    </article>
  );
}
