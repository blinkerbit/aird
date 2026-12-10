// A card's photo, or its initials; groups show the group icon.
import { Avatar } from '@kit/avatar';
import { Icon } from '@kit/icons';
import { useContacts } from '../context';
import { usePhoto } from '../data/photos';
import { isGroup, personRef, type Card } from '../model/card';

export function CardAvatar({ card, size = 36 }: Readonly<{ card: Card; size?: number }>) {
  const { account } = useContacts();
  const url = usePhoto(account, card);
  if (isGroup(card)) {
    return (
      <span class="contacts-group-avatar" style={{ width: `${size}px`, height: `${size}px` }} aria-hidden="true">
        <Icon name="users" size={Math.round(size * 0.5)} />
      </span>
    );
  }
  return <Avatar person={personRef(card, url ?? undefined)} size={size} label="" />;
}
