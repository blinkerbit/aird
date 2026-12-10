// With entries ticked: how many, "select all", and what can be done to them
// (the same actions as the right-click menu: the first few as buttons, the
// rest under "More").
import { useActions } from '@actions';
import { Button, IconButton } from '@kit/button';
import type { Selection } from '@kit/list';
import { MenuButton } from '@kit/menu';
import { t } from '@lib/i18n';

export interface SelectionBarProps {
  readonly selection: Selection;
  /** Keys of every entry shown, for "select all". */
  readonly keys: readonly string[];
  readonly phone: boolean;
}

/** Shown as buttons first, in this order; the rest go under "More". */
const FIRST = ['files.download', 'files.share', 'files.move', 'files.delete'];

export function SelectionBar({ selection, keys, phone }: Readonly<SelectionBarProps>) {
  const count = selection.selected.value.size;
  const actions = useActions({ section: 'files', group: 'files' }).filter((action) => action.def.bulk || count === 1);
  const ranked = [...actions].sort((a, b) => rank(a.def.id) - rank(b.def.id));
  const room = phone ? 3 : 5;
  const buttons = ranked.filter((action) => FIRST.includes(action.def.id)).slice(0, room);
  const rest = ranked.filter((action) => !buttons.includes(action));
  return (
    <div class="files-selection" role="toolbar" aria-label={t('files.selection.label')}>
      <IconButton icon="x" label={t('files.selection.clear')} shortcut="Esc" onClick={() => selection.clear()} />
      <span class="files-selection-count" aria-live="polite">
        {t('files.selection.count', { count })}
      </span>
      {count < keys.length ? (
        <Button size="xs" variant="link" onClick={() => selection.selectAll(keys)}>
          {t('files.selection.all', { count: keys.length })}
        </Button>
      ) : null}
      <span class="files-selection-actions">
        {buttons.map((action) =>
          phone ? (
            <IconButton key={action.def.id} icon={action.def.icon ?? 'circle'} label={action.label} shortcut={action.keys.join(' ')} busy={action.running} onClick={() => action.run()} />
          ) : (
            <Button key={action.def.id} size="sm" variant={action.def.danger ? 'danger' : 'ghost'} icon={action.def.icon} busy={action.running} onClick={() => action.run()}>
              {action.label}
            </Button>
          ),
        )}
        {rest.length ? (
          <MenuButton
            label={t('files.selection.more')}
            size="sm"
            entries={rest.map((action) => ({ id: action.def.id, label: action.label, icon: action.def.icon, shortcut: action.keys.join(' ') || undefined, danger: action.def.danger, run: () => action.run() }))}
          />
        ) : null}
      </span>
    </div>
  );
}

function rank(id: string): number {
  const at = FIRST.indexOf(id);
  return at < 0 ? FIRST.length : at;
}
