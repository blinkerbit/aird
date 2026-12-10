// The reading pane while several rows are ticked and none is open: how many,
// and everything that can be done to them, as a grid of large buttons (the bulk
// bar's actions, with their shortcuts). With fewer than two ticked it shows
// what it wraps (the "nothing open" pane).
import type { ComponentChildren } from 'preact';
import { useId } from 'preact/hooks';
import { useActions } from '@actions';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { cx } from '@kit/cx';
import { t } from '@shell';
import { plural } from '../i18n';
import { listSelection, mailView } from '../state/context';

export function SelectionView({ children }: Readonly<{ children?: ComponentChildren }>) {
  const selection = listSelection.value;
  const count = selection?.count.value ?? 0;
  const view = mailView.value;
  const heading = useId();
  const bulk = useActions({ bulk: true, section: 'mail' });
  if (!selection || count < 2 || view?.open) return <>{children}</>;
  const noun = view?.conversations === false ? 'mail.noun.message' : 'mail.noun.conversation';
  return (
    <section class="mail-selection-view" aria-labelledby={heading}>
      <span class="mail-selection-badge" aria-hidden="true">
        <Icon name="list-checks" size={28} />
      </span>
      <h2 id={heading} class="mail-selection-title">
        {t('mail.selection.title', { what: plural(noun, count) })}
      </h2>
      <div class="mail-selection-grid" role="group" aria-label={t('mail.selection.actions')}>
        {bulk.map((action) => (
          <button
            key={action.def.id}
            type="button"
            class={cx('mail-selection-action', action.def.danger && 'mail-selection-danger')}
            aria-busy={action.running || undefined}
            disabled={action.running}
            onClick={() => void action.run()}
          >
            <Icon name={action.running ? 'refresh-cw' : (action.def.icon ?? 'circle')} size={22} class={action.running ? 'mail-spin' : undefined} />
            <span class="mail-selection-label">{action.label}</span>
            {action.keys.length ? (
              <span class="mail-selection-keys" aria-hidden="true">
                {action.keys.map((key) => (
                  <kbd key={key}>{key}</kbd>
                ))}
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <Button variant="ghost" icon="x" onClick={() => selection.clear()}>
        {t('mail.bulk.clear')}
      </Button>
    </section>
  );
}
