// The options under a combobox: pickers, query suggestions and the command bar.
// Focus stays in the text box; the active option is announced through
// aria-activedescendant, follows the pointer, and scrolls into view.
import type { ComponentChildren } from 'preact';
import { useLayoutEffect } from 'preact/hooks';
import { cx } from '../cx';

export interface OptionSection<T> {
  readonly key: string;
  /** Already translated; null for none. */
  readonly heading: string | null;
  readonly items: readonly T[];
}

export interface OptionListProps<T> {
  id: string;
  /** Already translated. */
  label: string;
  sections: readonly OptionSection<T>[];
  /** Index across all sections. */
  active: number;
  itemKey: (item: T) => string;
  render: (item: T, active: boolean) => ComponentChildren;
  onActive: (index: number) => void;
  onPick: (item: T) => void;
  busy?: boolean;
  /** Shown after the options: no matches, searching, failed. */
  status?: ComponentChildren;
  class?: string;
}

export function optionId(listId: string, index: number): string {
  return `${listId}-${index}`;
}

/** Options in order, across sections. */
export function flatOptions<T>(sections: readonly OptionSection<T>[]): T[] {
  return sections.flatMap((section) => section.items);
}

const PAGE = 8;

/** Where Up, Down, Page Up and Page Down move the active option (wrapping at the ends); null for other keys. */
export function moveActive(key: string, active: number, count: number): number | null {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowDown':
      return (active + 1) % count;
    case 'ArrowUp':
      return (active - 1 + count) % count;
    case 'PageDown':
      return Math.min(count - 1, active + PAGE);
    case 'PageUp':
      return Math.max(0, active - PAGE);
    default:
      return null;
  }
}

export function OptionList<T>(props: Readonly<OptionListProps<T>>) {
  const { id, label, sections, active, itemKey, render, onActive, onPick, busy, status, class: className } = props;
  useLayoutEffect(() => {
    const option = document.getElementById(optionId(id, active));
    if (option && typeof option.scrollIntoView === 'function') option.scrollIntoView({ block: 'nearest' });
  }, [id, active]);
  let index = -1;
  return (
    <div id={id} role="listbox" aria-label={label} aria-busy={busy} class={cx('kit-options', className)}>
      {sections.map((section) =>
        section.items.length ? (
          <div key={section.key} role="group" aria-label={section.heading ?? undefined}>
            {section.heading ? (
              <div class="kit-picker-group" aria-hidden="true">
                {section.heading}
              </div>
            ) : null}
            {section.items.map((item) => {
              index++;
              const at = index;
              return (
                <div
                  key={itemKey(item)}
                  id={optionId(id, at)}
                  role="option"
                  aria-selected={at === active}
                  class={cx('kit-picker-option', at === active && 'kit-picker-option-active')}
                  // Keep focus (and the caret) in the text box.
                  onPointerDown={(event) => event.preventDefault()}
                  onPointerMove={() => {
                    if (at !== active) onActive(at);
                  }}
                  onClick={() => onPick(item)}
                >
                  {render(item, at === active)}
                </div>
              );
            })}
          </div>
        ) : null,
      )}
      {status}
    </div>
  );
}
