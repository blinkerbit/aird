// The signs guide: what each sign points at (@ a person, $$ a list, …), with an
// example, and a few tips. A sheet on phones, a dialog elsewhere. Pressing a
// sign closes the guide and types the sign where the person was writing.
//
//   <RefGuide open={open} kinds={kinds} place="chat.conversation" everyone onClose={…} onSign={(sign) => …} />
//   <TextArea … labelAction={<RefGuideButton onOpen={refs.openGuide} />} />   (useRefInput has the guide)
import { useRef } from 'preact/hooks';
import type { RefKind } from '@contracts/refs';
import { SIGNS } from '@contracts/refs';
import { breakpoint } from '../layout/breakpoint';
import { t } from '@lib/i18n';
import { kindDefsNow } from '@lib/refs/registry';
import { IconButton } from '../button';
import { Dialog } from '../dialog';
import { kindName } from './labels';

/** Places where '@' does more than name someone: what it does there is said (other places say only what it is). */
const PLACES: Readonly<Record<string, string>> = { 'chat.conversation': 'chat', 'lists.item': 'list', 'polls.poll': 'poll', 'mail.email': 'mail' };

/** The rows, in the order a person meets them. A list line is shown with its list. */
export const GUIDE_KINDS: readonly RefKind[] = ['person', 'group', 'tag', 'list', 'poll', 'meet', 'mail', 'event', 'file'];

export interface RefGuideProps {
  readonly open: boolean;
  /** Only these kinds (default: every kind the person has). */
  readonly kinds?: readonly RefKind[];
  /** Where the text is seen (a RefPlace kind, 'lists.item'): says what '@' and '@@' do there. */
  readonly place?: string | null;
  /** Offer '@everyone' (a group chat). */
  readonly everyone?: boolean;
  /** Ctrl/⌘+K opens the picker in this box. */
  readonly picker?: boolean;
  /** Phones get the sign bar in this box (default yes). */
  readonly signBar?: boolean;
  readonly onClose: () => void;
  /** The closing animation has finished (after onSign). */
  readonly onClosed?: () => void;
  /** A sign was pressed: the guide has closed and focus is back; type it. */
  readonly onSign?: (sign: string, kind: RefKind) => void;
}

/** The kinds the guide shows: those allowed here that the person has (all of them until the kinds have loaded). */
export function guideKinds(allowed?: readonly RefKind[]): RefKind[] {
  const have = new Set(kindDefsNow().map((def) => def.kind));
  return GUIDE_KINDS.filter((kind) => {
    const asked = kind === 'person' ? ['person', 'contact'] : [kind];
    if (allowed && !asked.some((one) => allowed.includes(one as RefKind))) return false;
    return !have.size || asked.some((one) => have.has(one as RefKind));
  });
}

interface Row {
  readonly key: string;
  /** What the row shows. */
  readonly shown: string;
  /** What pressing it types. */
  readonly sign: string;
  readonly kind: RefKind;
  readonly name: string;
  readonly what: string;
  readonly example: string;
}

/** What a kind points at; for a person or a group, what naming them does here too. */
function whatText(kind: RefKind, place: string | null | undefined): string {
  const where = place ? PLACES[place] : undefined;
  if (where && (kind === 'person' || kind === 'group')) return t(`core.refs.guide.${kind}.${where}`);
  return t(`core.refs.guide.what.${kind}`);
}

/** A row per sign, a list's line just after the list, and '@everyone' (in a group). */
function guideRows(shown: readonly RefKind[], everyone: boolean, place: string | null | undefined): Row[] {
  const defs = kindDefsNow();
  const name = (kind: RefKind) => kindName(kind, defs.find((def) => def.kind === kind));
  const rows: Row[] = shown.flatMap((kind): Row[] => {
    const row: Row = { key: kind, shown: SIGNS[kind], sign: SIGNS[kind], kind, name: name(kind), what: whatText(kind, place), example: t(`core.refs.guide.example.${kind}`) };
    if (kind !== 'list') return [row];
    return [row, { key: 'line', shown: `${SIGNS.list}/`, sign: SIGNS.list, kind: 'line', name: name('line'), what: t('core.refs.guide.what.line'), example: t('core.refs.guide.example.line') }];
  });
  if (everyone && shown.includes('person')) rows.push({ key: 'everyone', shown: '@', sign: '@everyone ', kind: 'person', name: t('core.refs.guide.everyone'), what: t('core.refs.guide.what.everyone'), example: '@everyone' });
  return rows;
}

/** The tips: the word instead of a sign, the quickest way to find anything here, peeks, access, mail. */
function guideTips(phone: boolean, picker: boolean, signBar: boolean): string[] {
  const tips = [t('core.refs.guide.tip.word')];
  if (phone && signBar) tips.push(t('core.refs.guide.tip.bar'));
  else if (!phone && picker) tips.push(t('core.refs.guide.tip.picker'));
  tips.push(t('core.refs.guide.tip.peek'), t('core.refs.guide.tip.access'), t('core.refs.guide.tip.mail'));
  return tips;
}

export function RefGuide({ open, kinds, place, everyone = false, picker = true, signBar = true, onClose, onClosed, onSign }: RefGuideProps) {
  // The sign waits until the guide has gone and focus is back in the box.
  const pending = useRef<{ sign: string; kind: RefKind } | null>(null);
  const phone = breakpoint().value === 'phone';
  const choose = (row: Row): void => {
    pending.current = { sign: row.sign, kind: row.kind };
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('core.refs.guide.title')}
      description={t('core.refs.guide.intro')}
      size="sm"
      variant="sheet"
      class="kit-ref-guide"
      onClosed={() => {
        const picked = pending.current;
        pending.current = null;
        if (picked) onSign?.(picked.sign, picked.kind);
        onClosed?.();
      }}
    >
      <ul class="kit-ref-guide-list" aria-label={t('core.refs.guide.signs')}>
        {guideRows(guideKinds(kinds), everyone, place).map((row) => (
          <GuideRow key={row.key} sign={row.shown} name={row.name} what={row.what} example={row.example} onPick={onSign ? () => choose(row) : undefined} />
        ))}
      </ul>
      <h3 class="kit-ref-guide-head">{t('core.refs.guide.tips')}</h3>
      <ul class="kit-ref-guide-tips">
        {guideTips(phone, picker, signBar).map((tip) => (
          <li key={tip}>{tip}</li>
        ))}
      </ul>
    </Dialog>
  );
}

function GuideRow({ sign, name, what, example, onPick }: Readonly<{ sign: string; name: string; what: string; example: string; onPick: (() => void) | undefined }>) {
  const body = (
    <>
      <span class="kit-ref-guide-sign" data-long={sign.length > 2 ? '' : undefined} aria-hidden="true">
        {sign}
      </span>
      <span class="kit-ref-guide-text">
        <span class="kit-ref-guide-name">{name}</span>
        <span class="kit-ref-guide-what">{what}</span>
      </span>
      <code class="kit-ref-guide-example">{example}</code>
    </>
  );
  return (
    <li>
      {onPick ? (
        <button type="button" class="kit-ref-guide-row" aria-label={t('core.refs.guide.type', { sign, kind: name })} onClick={onPick}>
          {body}
        </button>
      ) : (
        <div class="kit-ref-guide-row">{body}</div>
      )}
    </li>
  );
}

/** ⓘ beside a box that takes signs (a field's labelAction, a toolbar): opens the signs guide. */
export function RefGuideButton({ onOpen, size = 'xs' }: Readonly<{ onOpen: () => void; size?: 'xs' | 'sm' }>) {
  return (
    <IconButton
      icon="info"
      label={t('core.refs.guide.open')}
      size={size}
      variant="ghost"
      class="kit-ref-guide-button"
      // Pressing it keeps the box's caret where it was, so a sign picked in the guide goes there.
      onMouseDown={(event: MouseEvent) => event.preventDefault()}
      onClick={onOpen}
    />
  );
}
