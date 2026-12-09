import type { IconName } from '@contracts/ui';
import type { TagColor, TagRef } from '@contracts/wire.generated';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { Icon } from '../icons';
import { toneClass } from '../tokens';

export interface ChipProps {
  /** Already translated, or user content. */
  label: string;
  icon?: IconName;
  color?: TagColor;
  /** Makes it a toggle (aria-pressed). */
  selected?: boolean;
  onClick?: () => void;
  /** Shows a remove button. */
  onRemove?: () => void;
  size?: 'sm' | 'md';
  title?: string;
  class?: string;
}

export function Chip({ label, icon, color = 'neutral', selected, onClick, onRemove, size = 'md', title, class: className }: Readonly<ChipProps>) {
  const content = (
    <>
      {icon ? <Icon name={icon} size={size === 'sm' ? 12 : 14} /> : null}
      <span class="kit-chip-label">{label}</span>
    </>
  );
  return (
    <span
      class={cx('kit-chip', toneClass(color), `kit-chip-${size}`, selected && 'kit-chip-selected', className)}
      title={title}
      data-color={color}
    >
      {onClick ? (
        <button type="button" class="kit-chip-main" aria-pressed={selected} onClick={onClick}>
          {content}
        </button>
      ) : (
        <span class="kit-chip-main">{content}</span>
      )}
      {onRemove ? (
        <button
          type="button"
          class="kit-chip-remove"
          aria-label={t('core.action.removeNamed', { name: label })}
          onClick={(event) => {
            event.stopPropagation();
            onRemove();
          }}
        >
          <Icon name="x" size={12} />
        </button>
      ) : null}
    </span>
  );
}

/** A tag from Aird's one tag set. */
export function TagChip({ tag, onRemove, onClick, size = 'sm' }: Readonly<{ tag: TagRef; onRemove?: () => void; onClick?: () => void; size?: 'sm' | 'md' }>) {
  return <Chip label={tag.name} color={tag.color} icon="tag" onRemove={onRemove} onClick={onClick} size={size} />;
}
