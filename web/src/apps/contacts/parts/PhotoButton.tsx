// Change a card's photo: pick an image, it is cropped and shrunk here,
// uploaded, and set on the card.
import { useRef, useState } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { useContacts } from '../context';
import { patchCards } from '../data/changes';
import { PHOTO_FILE_LIMIT, uploadPhoto } from '../data/photos';
import { photoOf, type Card } from '../model/card';

export async function setPhotoFromFile(account: string, card: Card, file: File): Promise<boolean> {
  if (!file.type.startsWith('image/')) {
    toast({ message: t('contacts.photo.notImage'), tone: 'error' });
    return false;
  }
  if (file.size > PHOTO_FILE_LIMIT) {
    toast({ message: t('contacts.photo.tooBig'), tone: 'error' });
    return false;
  }
  try {
    const patch = await uploadPhoto(account, card, file);
    const handle = patchCards(account, { [card.id]: patch }, t('contacts.photo.changed'));
    await handle?.done;
    toast({ message: t('contacts.photo.changed'), tone: 'success' });
    return true;
  } catch {
    toast({ message: t('contacts.photo.failed'), tone: 'error' });
    return false;
  }
}

export function PhotoButton({ card }: Readonly<{ card: Card }>) {
  const { account } = useContacts();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    await setPhotoFromFile(account, card, file);
    setBusy(false);
    if (input.current) input.current.value = '';
  };
  return (
    <>
      <IconButton
        icon="camera"
        size="xs"
        variant="secondary"
        class="contacts-photo-button"
        busy={busy}
        disabled={card.id.startsWith('#')}
        label={photoOf(card) ? t('contacts.photo.change') : t('contacts.photo.add')}
        onClick={() => input.current?.click()}
      />
      <input ref={input} type="file" accept="image/*" class="contacts-file-input" tabIndex={-1} aria-hidden="true" onChange={(event) => void pick(event.currentTarget.files?.[0])} />
    </>
  );
}
