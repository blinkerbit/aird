// Export contacts as vCard 4.0 (with photos, when asked) or as a CSV file
// Google Contacts and Outlook both read.
import { useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Check, RadioGroup } from '@kit/field';
import { useBreakpoint } from '@kit/layout';
import { toast } from '@kit/toast';
import { getEngine } from '@engine';
import { t } from '@shell';
import { useContacts, type ContactsData } from '../context';
import { countText } from '../format';
import { isGroup, photoOf, type Card } from '../model/card';
import { cardsToCsv } from '../model/csv';
import { cardsToVcf } from '../model/vcard';
import { saveFile } from '../ops';
import { useVisible } from '../visible';

type Scope = 'chosen' | 'shown' | 'all';
type Format = 'vcard' | 'csv';

async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/** Photos stored as blobs, read as data URIs (by blob id) so they can go inside the file. */
export async function photoData(account: string, cards: readonly Card[], onProgress?: (done: number) => void): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let done = 0;
  for (const card of cards) {
    const media = photoOf(card);
    if (media?.blobId && !out.has(media.blobId)) {
      try {
        const blob = await getEngine().download(account, media.blobId, 'photo', media.mediaType ?? 'image/jpeg');
        out.set(media.blobId, `data:${blob.type || media.mediaType || 'image/jpeg'};base64,${await blobBase64(blob)}`);
      } catch {
        // A photo that can't be read is left out; the contact still goes.
      }
    }
    done += 1;
    onProgress?.(done);
  }
  return out;
}

function today(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export async function exportCards(data: ContactsData, cards: readonly Card[], format: Format, photos: boolean, onProgress?: (done: number) => void): Promise<void> {
  const name = `contacts-${today()}`;
  if (format === 'csv') {
    saveFile(cardsToCsv(cards.filter((card) => !isGroup(card))), `${name}.csv`, 'text/csv;charset=utf-8');
    return;
  }
  const data64 = photos ? await photoData(data.account, cards, onProgress) : undefined;
  saveFile(cardsToVcf(cards, data64), `${name}.vcf`, 'text/vcard;charset=utf-8');
}

export function ExportDialog({ ids, onClose }: Readonly<{ ids: readonly string[] | null; onClose: () => void }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const visible = useVisible();
  const chosen = (ids ?? []).map((id) => data.cards.byId.get(id)).filter((card): card is Card => card !== undefined);
  const shown = visible.map((entry) => entry.item);
  const [scope, setScope] = useState<Scope>(chosen.length ? 'chosen' : 'shown');
  const [format, setFormat] = useState<Format>('vcard');
  const [photos, setPhotos] = useState(true);
  const [progress, setProgress] = useState<number | null>(null);
  const lists: Readonly<Record<Scope, readonly Card[]>> = { chosen, shown, all: data.cards.cards };
  const cards = lists[scope];

  const options: { value: Scope; label: string }[] = [];
  if (chosen.length) options.push({ value: 'chosen', label: countText(chosen.length, 'contacts.export.chosenOne', 'contacts.export.chosenMany') });
  if (shown.length !== data.cards.cards.length) options.push({ value: 'shown', label: countText(shown.length, 'contacts.export.shownOne', 'contacts.export.shownMany') });
  options.push({ value: 'all', label: countText(data.cards.cards.length, 'contacts.export.allOne', 'contacts.export.allMany') });

  const start = async () => {
    setProgress(0);
    try {
      await exportCards(data, cards, format, photos, setProgress);
      toast({ message: countText(cards.length, 'contacts.export.doneOne', 'contacts.export.doneMany'), tone: 'success' });
      onClose();
    } catch {
      toast({ message: t('contacts.export.failed'), tone: 'error' });
    } finally {
      setProgress(null);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('contacts.export.title')}
      size="md"
      variant={breakpoint === 'phone' ? 'sheet' : 'dialog'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="download" disabled={!cards.length} busy={progress !== null} onClick={start}>
            {t('contacts.export.save')}
          </Button>
        </>
      }
    >
      <div class="contacts-import-options">
        {options.length > 1 ? <RadioGroup label={t('contacts.export.which')} options={options} value={options.some((option) => option.value === scope) ? scope : 'all'} onChange={setScope} /> : null}
        <RadioGroup
          label={t('contacts.export.format')}
          options={[
            { value: 'vcard', label: t('contacts.export.vcard'), description: t('contacts.export.vcardHint') },
            { value: 'csv', label: t('contacts.export.csv'), description: t('contacts.export.csvHint') },
          ]}
          value={format}
          onChange={setFormat}
        />
        {format === 'vcard' ? <Check label={t('contacts.export.photos')} description={t('contacts.export.photosHint')} checked={photos} onChange={setPhotos} /> : null}
        {progress !== null && format === 'vcard' && photos ? (
          <p class="text-sm text-fg-muted" aria-live="polite">
            {t('contacts.export.progress', { done: progress, total: cards.length })}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
