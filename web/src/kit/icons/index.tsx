import { signal } from '@preact/signals';
import { h } from 'preact';
import type { IconName } from '@contracts/ui';
import { cx } from '../cx';
import { coreIcons } from './core';
import type { IconNode } from './types';

export type { IconNode } from './types';

const registry = signal<Readonly<Record<string, IconNode>>>(coreIcons);

/** Add icons (usually from a section's lazy chunk). Existing names are replaced. */
export function registerIcons(icons: Readonly<Record<string, IconNode>>): void {
  registry.value = { ...registry.value, ...icons };
}

export function hasIcon(name: IconName): boolean {
  return Object.hasOwn(registry.value, name);
}

export interface IconProps {
  name: IconName;
  /** Pixel size of the square icon. */
  size?: number;
  /** Set when the icon carries meaning on its own; otherwise it is hidden from screen readers. */
  label?: string;
  class?: string;
  strokeWidth?: number;
}

/** An icon from the registry. Unknown names show a question mark, so gaps are visible. */
export function Icon({ name, size = 18, label, class: className, strokeWidth = 2 }: Readonly<IconProps>) {
  const node = registry.value[name] ?? registry.value['circle-help'] ?? [];
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={strokeWidth}
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cx('kit-icon shrink-0', className)}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
      focusable="false"
      data-icon={name}
    >
      {node.map(([tag, attrs], index) => h(tag, { key: index, ...attrs }))}
    </svg>
  );
}
