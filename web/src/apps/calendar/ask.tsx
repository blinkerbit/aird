// A question with a few answers ("This event / This and following / All
// events"; "Send updates / Don't send"), as a dialog. One shows at a time.
import { signal } from '@preact/signals';
import { Button } from '@kit/button';
import type { ButtonVariant } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { t } from '@shell';

export interface Choice<V extends string> {
  readonly value: V;
  /** Already translated. */
  readonly label: string;
  readonly description?: string;
  readonly icon?: string;
  readonly variant?: ButtonVariant;
}

interface Request {
  readonly title: string;
  readonly body?: string;
  readonly choices: readonly Choice<string>[];
  readonly resolve: (value: string | null) => void;
}

const current = signal<Request | null>(null);
const shown = signal<Request | null>(null);

/** Ask; resolves with the chosen value, or null when cancelled. */
export function choose<V extends string>(title: string, choices: readonly Choice<V>[], body?: string): Promise<V | null> {
  current.peek()?.resolve(null);
  return new Promise((resolve) => {
    const request: Request = { title, body, choices, resolve: resolve as (value: string | null) => void };
    current.value = request;
    shown.value = request;
  });
}

function answer(value: string | null): void {
  const request = current.peek();
  if (!request) return;
  current.value = null;
  request.resolve(value);
}

/** Render once in the screen. */
export function ChoiceHost() {
  const request = shown.value;
  return (
    <Dialog
      open={current.value !== null}
      onClose={() => answer(null)}
      onClosed={() => {
        if (current.peek() === null) shown.value = null;
      }}
      title={request?.title ?? ''}
      description={request?.body}
      size="sm"
      footer={
        <Button variant="ghost" onClick={() => answer(null)}>
          {t('calendar.cancel')}
        </Button>
      }
    >
      <div class="flex flex-col gap-2" role="group" aria-label={request?.title ?? ''}>
        {request?.choices.map((choice, index) => (
          <button
            key={choice.value}
            type="button"
            class={`cal-choice${index === 0 ? ' cal-choice-first' : ''}`}
            data-variant={choice.variant ?? 'secondary'}
            onClick={() => answer(choice.value)}
          >
            {choice.icon ? <Icon name={choice.icon} size={18} /> : null}
            <span class="flex min-w-0 flex-col items-start text-start">
              <span class="font-medium">{choice.label}</span>
              {choice.description ? <span class="text-fg-muted text-sm">{choice.description}</span> : null}
            </span>
          </button>
        ))}
      </div>
    </Dialog>
  );
}
