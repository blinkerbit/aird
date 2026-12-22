// "Which one?" when a repeat is picked as a reference: the next time only
// ("This one, Mon 22 Dec") or the whole series. Asked wherever the reference
// is being written (a chat, a list, a mail), so it uses the kit's dialog
// host, not the calendar screen's.
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { t } from '@shell';

export type WhichAnswer = 'one' | 'series';

interface Choice {
  readonly value: WhichAnswer;
  readonly icon: string;
  readonly label: string;
  readonly hint: string;
}

/** Resolves 'one' or 'series', or null when cancelled. */
export function askWhich(title: string, day: string): Promise<WhichAnswer | null> {
  const choices: readonly Choice[] = [
    { value: 'one', icon: 'calendar', label: t('calendar.ref.thisOne', { day }), hint: t('calendar.ref.thisOneHint') },
    { value: 'series', icon: 'repeat', label: t('calendar.ref.series'), hint: t('calendar.ref.seriesHint') },
  ];
  return openDialog<WhichAnswer>((slot) => (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={t('calendar.ref.whichTitle')}
      description={t('calendar.ref.whichBody', { title })}
      size="sm"
      footer={
        <Button variant="ghost" onClick={() => slot.done(null)}>
          {t('calendar.cancel')}
        </Button>
      }
    >
      <div class="flex flex-col gap-2" role="group" aria-label={t('calendar.ref.whichTitle')}>
        {choices.map((choice, index) => (
          <button
            key={choice.value}
            type="button"
            class={`cal-choice${index === 0 ? ' cal-choice-first' : ''}`}
            data-variant={index === 0 ? 'primary' : 'secondary'}
            onClick={() => slot.done(choice.value)}
          >
            <Icon name={choice.icon} size={18} />
            <span class="flex min-w-0 flex-col items-start text-start">
              <span class="font-medium">{choice.label}</span>
              <span class="text-fg-muted text-sm">{choice.hint}</span>
            </span>
          </button>
        ))}
      </div>
    </Dialog>
  ));
}
