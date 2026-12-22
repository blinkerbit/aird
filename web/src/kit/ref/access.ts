// The questions after a pick, where others can see the text (docs/references-api.md §5
// "Access questions"): "Give people here access?" for a list, poll or meeting
// some of them can't open, and "Let people here see it?" for your own email,
// event or file. A reference alone never gives access.
//
//   await accessQuestions(place, option, token);   // useRefInput does this after each pick
import type { RefOption, RefPlace, RefToken } from '@contracts/refs';
import { t } from '@lib/i18n';
import { refsUser } from '@lib/refs/config';
import { kindDef } from '@lib/refs/registry';
import { confirmDialog } from '../dialog';
import { toast } from '../toast';
import { shareForPlace } from './share-e2ee';

const SHAREABLE = new Set(['list', 'line', 'poll', 'meet']);
const PERSONAL = new Set(['mail', 'event', 'file']);

type Def = NonNullable<Awaited<ReturnType<typeof kindDef>>>;

/** "Let people here see it?" for your own email, event or file: a read-only share for the place. */
async function askShare(place: RefPlace, def: Def, option: RefOption, token: RefToken, people: string[]): Promise<void> {
  if (!def.snapshot || (place.canShare && !place.canShare(option))) return;
  const title = option.title;
  const yes = await confirmDialog({
    title: t('core.refs.share.title'),
    body: t(option.kind === 'mail' ? 'core.refs.share.bodyMail' : 'core.refs.share.body', { title, count: people.length }),
    confirmLabel: t('core.refs.share.yes'),
    cancelLabel: t('core.refs.share.no'),
  });
  if (place.onAnswer) {
    place.onAnswer({ question: 'share', option, token, people, yes });
    return;
  }
  if (!yes) return;
  const snapshot = await def.snapshot(option);
  const files = def.shareFiles ? await def.shareFiles(option) : undefined;
  // Sealed to the place's key when it's end to end (./share-e2ee); as before otherwise.
  await shareForPlace(place, token, snapshot, files);
  toast({ message: t('core.refs.share.done', { title }), tone: 'success', timeoutMs: 3000 });
}

/** "Give people here access?" for a list, poll or meeting some of them can't open. */
async function askAccess(place: RefPlace, def: Def, option: RefOption, token: RefToken, people: string[]): Promise<void> {
  if (!SHAREABLE.has(option.kind) || !def.share || !place.canShare?.(option)) return;
  const missing = def.needsAccess ? await def.needsAccess(option, people) : people;
  if (!missing.length) return;
  const title = option.title;
  const yes = await confirmDialog({
    title: t('core.refs.access.title'),
    body: t('core.refs.access.body', { title, count: missing.length }),
    confirmLabel: t('core.refs.access.yes'),
    cancelLabel: t('core.refs.access.no'),
  });
  if (place.onAnswer) {
    place.onAnswer({ question: 'access', option, token, people: missing, yes });
    return;
  }
  if (!yes) return;
  await def.share(option, missing);
  toast({ message: t('core.refs.access.done', { title }), tone: 'success', timeoutMs: 3000 });
}

/** Ask what the place's people may see of a picked item, and act on the answer. Never throws. */
export async function accessQuestions(place: RefPlace | null | undefined, option: RefOption, token: RefToken): Promise<void> {
  if (!place) return;
  try {
    const me = refsUser();
    const people = [...new Set(place.people())].filter((name) => name && name !== me);
    if (!people.length) return;
    const def = await kindDef(option.kind);
    if (!def) return;
    if (option.personal || PERSONAL.has(option.kind)) await askShare(place, def, option, token, people);
    else await askAccess(place, def, option, token, people);
  } catch {
    toast({ message: t('core.refs.share.failed', { title: option.title }), tone: 'error' });
  }
}
