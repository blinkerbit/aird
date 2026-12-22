// Automatic tags as Tags shows them: a quiet outlined chip marked ✦, the
// translated name of the fixed key, and where one came from ("From chat
// Family"). They are never shared and can only be recoloured.
import type { TagColor } from '@contracts/wire.generated';
import { Chip } from '@kit/chip';
import type { MenuEntry } from '@kit/menu';
import { TAG_COLORS } from '@kit/tokens';
import { t } from '@shell';
import type { Origin } from '../data/api';

/** The automatic tag's name in the reader's language (fixed keys, never renamed). */
export const autoName = (key: string): string => t(`tags.auto.name.${key}`);
export const autoAbout = (key: string): string => t(`tags.auto.about.${key}`);

/** The ✦ chip. */
export function AutoChip({ ruleKey, color = 'neutral', size = 'sm' }: Readonly<{ ruleKey: string; color?: TagColor; size?: 'sm' | 'md' }>) {
  return <Chip size={size} color={color} label={autoName(ruleKey)} class="tags-chip-auto" title={t('tags.auto.chipTitle')} />;
}

const FROM: Readonly<Record<string, string>> = {
  'chat.conversation': 'chat',
  'chat.message': 'chat',
  'mail.email': 'mail',
  'mail.thread': 'mail',
  'mail.message': 'mail',
  'calendar.event': 'event',
  'booking.booking': 'booking',
  'files.folder': 'folder',
};

/** "From chat Family", or '' when nothing is known. */
export function originText(origin: Origin | null | undefined): string {
  if (!origin?.title) return '';
  const kind = FROM[origin.kind ?? ''] ?? 'other';
  return t(`tags.auto.from.${kind}`, { title: origin.title });
}

/** Colour choices for an automatic tag (the only change it takes). */
export function colorMenu(current: TagColor, pick: (color: TagColor) => void): readonly MenuEntry[] {
  return TAG_COLORS.map((tone) => ({ id: `color-${tone}`, label: t(`tags.color.${tone}`), checked: tone === current, run: () => pick(tone) }));
}
