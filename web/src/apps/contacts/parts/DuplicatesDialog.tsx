// Find contacts that are the same person (same email, phone or full name)
// and merge them: one card keeps everything the others had, groups follow,
// and Undo puts the originals back.
import { useMemo, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { RadioGroup } from '@kit/field';
import { useBreakpoint } from '@kit/layout';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { groupsOf, useContacts, type ContactsData } from '../context';
import { mergeInto } from '../data/changes';
import { countText } from '../format';
import { cardName, emailsOf, isGroup, phonesOf, primaryOrg, type Card } from '../model/card';
import { findDuplicates, mergeCards, richness, type DuplicateSet } from '../model/dedupe';

interface Choice {
  readonly set: DuplicateSet;
  readonly cards: readonly Card[];
}

function describe(card: Card): string {
  return [emailsOf(card)[0], phonesOf(card)[0], primaryOrg(card)].filter(Boolean).join(' · ');
}

/** Sets to show: the duplicates found, or the cards picked by hand as one set. */
export function duplicateChoices(cards: readonly Card[], byId: ReadonlyMap<string, Card>, ids: readonly string[] | null): Choice[] {
  if (ids) {
    const picked = ids
      .map((id) => byId.get(id))
      .filter((card): card is Card => card !== undefined && !isGroup(card))
      .sort((a, b) => richness(b) - richness(a));
    return picked.length > 1 ? [{ set: { ids: picked.map((card) => card.id), reasons: [] }, cards: picked }] : [];
  }
  return findDuplicates(cards).map((set) => ({ set, cards: set.ids.map((id) => byId.get(id)).filter((card): card is Card => card !== undefined) }));
}

export function mergeSet(data: ContactsData, cards: readonly Card[], keepId: string): Promise<void> {
  const keep = cards.find((card) => card.id === keepId) ?? cards[0];
  if (!keep) return Promise.resolve();
  const others = cards.filter((card) => card !== keep);
  const label = t('contacts.merge.done', { name: cardName(keep) });
  const merge = mergeInto(data.account, keep, others, groupsOf(data.cards.cards, data.locale), label);
  toast({ message: label, undo: () => merge.undo() });
  return merge.handle.queued.then(() => undefined);
}

function reasonText(set: DuplicateSet): string {
  return set.reasons.map((reason) => t(`contacts.merge.reason.${reason}`)).join(', ');
}

function MergeSet({ choice, onMerged }: Readonly<{ choice: Choice; onMerged: () => void }>) {
  const data = useContacts();
  const [keep, setKeep] = useState(choice.cards[0]?.id ?? '');
  const merged = useMemo(() => mergeCards([...choice.cards].sort((a, b) => Number(b.id === keep) - Number(a.id === keep))), [choice.cards, keep]);
  const name = cardName(choice.cards[0] ?? merged);
  return (
    <section class="contacts-merge-set" aria-label={name}>
      <RadioGroup
        label={choice.set.reasons.length ? t('contacts.merge.sameAs', { reasons: reasonText(choice.set) }) : t('contacts.merge.keepWhich')}
        options={choice.cards.map((card) => ({ value: card.id, label: cardName(card) || t('contacts.list.noName'), description: describe(card) }))}
        value={keep}
        onChange={setKeep}
      />
      <p class="text-sm text-fg-muted">
        {t('contacts.merge.result', {
          emails: String(emailsOf(merged).length),
          phones: String(phonesOf(merged).length),
        })}
      </p>
      <Button
        variant="secondary"
        size="sm"
        icon="users"
        onClick={async () => {
          await mergeSet(data, choice.cards, keep);
          onMerged();
        }}
      >
        {countText(choice.cards.length, 'contacts.merge.mergeOne', 'contacts.merge.mergeMany')}
      </Button>
    </section>
  );
}

export function DuplicatesDialog({ ids, onClose }: Readonly<{ ids: readonly string[] | null; onClose: () => void }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const choices = useMemo(() => duplicateChoices(data.cards.cards, data.cards.byId, ids), [data.cards.cards, data.cards.byId, ids]);
  const open = choices.filter((choice) => !choice.set.ids.some((id) => done.has(id)));
  const markDone = (choice: Choice) => setDone((before) => new Set([...before, ...choice.set.ids]));

  const mergeAll = async () => {
    for (const choice of open) {
      await mergeSet(data, choice.cards, choice.cards[0]?.id ?? '');
      markDone(choice);
    }
    onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={ids ? t('contacts.merge.title') : t('contacts.merge.findTitle')}
      description={open.length ? countText(open.length, 'contacts.merge.setsOne', 'contacts.merge.setsMany') : undefined}
      size="lg"
      variant={breakpoint === 'phone' ? 'sheet' : 'dialog'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {open.length ? t('core.action.cancel') : t('contacts.merge.close')}
          </Button>
          {open.length > 1 ? (
            <Button variant="primary" icon="users" onClick={mergeAll}>
              {t('contacts.merge.all')}
            </Button>
          ) : null}
        </>
      }
    >
      {open.length ? (
        <div class="contacts-merge-list">
          {open.map((choice) => (
            <MergeSet key={choice.set.ids.join(' ')} choice={choice} onMerged={() => markDone(choice)} />
          ))}
        </div>
      ) : (
        <EmptyState icon="circle-check" title={t('contacts.merge.none')} body={t('contacts.merge.noneBody')} />
      )}
    </Dialog>
  );
}
