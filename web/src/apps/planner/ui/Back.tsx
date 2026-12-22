// Phones: the way back from My tasks or Decisions to the Planner's rail
// (tablets and desktops show the rail beside them).
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { t } from '@shell';

export function BackToRail() {
  if (useBreakpoint() !== 'phone') return null;
  return (
    <a class="planner-back btn btn-ghost btn-sm btn-square" href="/planner" aria-label={t('planner.back')}>
      <Icon name="arrow-left" size={18} />
    </a>
  );
}
