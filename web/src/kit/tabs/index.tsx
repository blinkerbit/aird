import type { ComponentChildren, TargetedKeyboardEvent } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { currentLanguage } from '@lib/i18n';
import { cx } from '../cx';
import { arrowIndex } from '../focus';
import { Icon } from '../icons';
import { motionMs } from '../motion';

export interface TabItem {
  id: string;
  /** Already translated. */
  label: string;
  icon?: IconName;
  badge?: number | string;
  disabled?: boolean;
}

export interface TabsProps {
  /** Prefix for element ids; pair with <TabPanel idBase=…>. */
  idBase: string;
  items: readonly TabItem[];
  value: string;
  onChange: (id: string) => void;
  /** Spoken name of the tab list. */
  label: string;
  /** 'line' underlines the current tab; 'pill' is a segmented control. */
  variant?: 'line' | 'pill';
  /** 'auto' selects a tab as focus reaches it; 'manual' waits for Enter or Space. */
  activation?: 'auto' | 'manual';
  size?: 'sm' | 'md';
  class?: string;
}

/** Room left beside a tab scrolled into view, past the edge fade. */
const EDGE = 24;

/** Scrolls the tab list sideways (never the page) so the selected tab shows. */
function revealSelected(box: HTMLElement | null): void {
  const tab = box?.querySelector<HTMLElement>('[data-selected]');
  if (!box || !tab || box.scrollWidth <= box.clientWidth) return;
  const outer = box.getBoundingClientRect();
  const inner = tab.getBoundingClientRect();
  let delta = 0;
  if (inner.left < outer.left + EDGE) delta = inner.left - outer.left - EDGE;
  else if (inner.right > outer.right - EDGE) delta = inner.right - outer.right + EDGE;
  if (delta) box.scrollBy({ left: delta, behavior: motionMs('medium') ? 'smooth' : 'instant' });
}

export function tabId(idBase: string, id: string): string {
  return `${idBase}-tab-${id}`;
}
export function panelId(idBase: string, id: string): string {
  return `${idBase}-panel-${id}`;
}

export function Tabs(props: Readonly<TabsProps>) {
  const { idBase, items, value, onChange, label, variant = 'line', activation = 'auto', size = 'md', class: className } = props;
  const list = useRef<HTMLDivElement>(null);
  const enabled = items.filter((item) => !item.disabled);

  useLayoutEffect(() => revealSelected(list.current), [value]);

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    const tabs = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])') ?? [])];
    const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
    const next = arrowIndex(event.key, current, tabs.length, 'horizontal');
    if (next === null) return;
    event.preventDefault();
    tabs[next]?.focus();
    const item = enabled[next];
    if (activation === 'auto' && item) onChange(item.id);
  };

  return (
    <div
      ref={list}
      role="tablist"
      aria-label={label}
      class={cx('kit-tabs', `kit-tabs-${variant}`, size === 'sm' && 'kit-tabs-sm', className)}
      onKeyDown={onKeyDown}
    >
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={tabId(idBase, item.id)}
            aria-selected={selected}
            aria-controls={panelId(idBase, item.id)}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            class="kit-tab"
            data-selected={selected ? '' : undefined}
            onClick={() => onChange(item.id)}
          >
            {item.icon ? <Icon name={item.icon} size={16} /> : null}
            <span>{item.label}</span>
            {item.badge ? <span class="badge badge-sm kit-tab-badge">{typeof item.badge === 'number' ? item.badge.toLocaleString(currentLanguage()) : item.badge}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ idBase, id, active, children, class: className }: Readonly<{ idBase: string; id: string; active: boolean; children: ComponentChildren; class?: string }>) {
  return (
    <div
      role="tabpanel"
      id={panelId(idBase, id)}
      aria-labelledby={tabId(idBase, id)}
      hidden={!active}
      tabIndex={0}
      class={cx('kit-tab-panel', className)}
    >
      {active ? children : null}
    </div>
  );
}
