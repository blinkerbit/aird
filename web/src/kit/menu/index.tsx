// Menus: dropdowns, "more" buttons and context menus, all from the same data.
// The actions layer turns ActionDefs into MenuEntry lists, so a menu item,
// its shortcut and its toolbar button never drift apart.
import type { Placement, VirtualElement } from '@floating-ui/dom';
import type { ComponentChildren, TargetedKeyboardEvent } from 'preact';
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { t } from '@lib/i18n';
import { Button, IconButton, type ButtonSize, type ButtonVariant } from '../button';
import { cx } from '../cx';
import { arrowIndex, typeahead } from '../focus';
import { Icon } from '../icons';
import { Popover, pointAnchor, type Anchor, type CloseReason } from '../popover';
import { toast } from '../toast';

export interface MenuItem {
  kind?: 'item';
  id: string;
  /** Already translated. */
  label: string;
  icon?: IconName;
  /** Shown on the right, for example "E" or "Ctrl+Enter". */
  shortcut?: string;
  /** A second, quieter line. */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Present for checkable items: shows a tick when true. */
  checked?: boolean;
  /** May return a promise; a failure shows an error toast. */
  run?: () => unknown;
  /** A submenu. */
  items?: readonly MenuEntry[];
}
export interface MenuSeparator {
  kind: 'separator';
}
export interface MenuHeading {
  kind: 'heading';
  label: string;
}
export type MenuEntry = MenuItem | MenuSeparator | MenuHeading;

export type MenuCloseReason = CloseReason | 'select' | 'tab';

const SUBMENU_HOVER_MS = 160;

function isItem(entry: MenuEntry): entry is MenuItem {
  return entry.kind === undefined || entry.kind === 'item';
}

function runItem(item: MenuItem): void {
  try {
    const result = item.run?.();
    if (result instanceof Promise) {
      result.catch(() => toast({ message: t('core.error.generic'), tone: 'error' }));
    }
  } catch {
    toast({ message: t('core.error.generic'), tone: 'error' });
  }
}

export interface MenuProps {
  anchor: Anchor | null;
  open: boolean;
  onClose: (reason: MenuCloseReason) => void;
  entries: readonly MenuEntry[];
  /** Spoken name of the menu. */
  label: string;
  placement?: Placement;
  /** Set on submenus; ArrowLeft closes them. */
  nested?: boolean;
  /** Which item takes focus on opening: the first, or the last (opened with ArrowUp). */
  focusItem?: 'first' | 'last';
}

export function Menu({ anchor, open, onClose, entries, label, placement = 'bottom-start', nested = false, focusItem = 'first' }: Readonly<MenuProps>) {
  const box = useRef<HTMLDivElement>(null);
  const [sub, setSub] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const items = entries.filter(isItem);

  const itemEls = (): HTMLElement[] => [...(box.current?.querySelectorAll<HTMLElement>('[data-menu-item]') ?? [])];
  const focusAt = (index: number) => itemEls()[index]?.focus();

  useLayoutEffect(() => {
    if (!open) {
      setSub(null);
      return;
    }
    focusAt(focusItem === 'last' ? itemEls().length - 1 : 0);
  }, [open]);

  const openSub = (item: MenuItem, el: HTMLElement) => {
    clearTimeout(hoverTimer.current);
    if (item.items?.length && !item.disabled) setSub({ id: item.id, anchor: el });
  };

  const activate = (item: MenuItem, el: HTMLElement) => {
    if (item.disabled) return;
    if (item.items?.length) {
      openSub(item, el);
      return;
    }
    onClose('select');
    runItem(item);
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    const els = itemEls();
    const current = els.indexOf(document.activeElement as HTMLElement);
    const moved = arrowIndex(event.key, current, els.length);
    if (moved !== null) {
      event.preventDefault();
      focusAt(moved);
      return;
    }
    const item = items[current];
    const el = els[current];
    if ((event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') && item && el) {
      if (event.key === 'ArrowRight' && !item.items?.length) return;
      event.preventDefault();
      activate(item, el);
      return;
    }
    if (event.key === 'ArrowLeft' && nested) {
      event.preventDefault();
      onClose('escape');
      return;
    }
    if (event.key === 'Tab') {
      onClose('tab');
      return;
    }
    const jump = typeahead(
      items.map((entry) => entry.label),
      event.key,
      current,
    );
    if (jump !== null && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      focusAt(jump);
    }
  };

  const subItem = sub ? items.find((item) => item.id === sub.id) : undefined;
  let itemIndex = -1;
  return (
    <>
      <Popover
        anchor={anchor}
        open={open}
        onClose={onClose}
        placement={placement}
        role="menu"
        label={label}
        focus={false}
        ref={box}
        class="kit-menu"
        onKeyDown={onKeyDown}
      >
        {entries.map((entry, entryIndex) => {
          if (entry.kind === 'separator') return <hr key={`sep-${entryIndex}`} class="kit-menu-separator" role="separator" />;
          if (entry.kind === 'heading') {
            return (
              <div key={`head-${entryIndex}`} class="kit-menu-heading" role="presentation">
                {entry.label}
              </div>
            );
          }
          itemIndex++;
          const index = itemIndex;
          const hasSub = !!entry.items?.length;
          const role = entry.checked === undefined ? 'menuitem' : 'menuitemcheckbox';
          return (
            <button
              key={entry.id}
              type="button"
              role={role}
              data-menu-item=""
              tabIndex={-1}
              class={cx('kit-menu-item', entry.danger && 'kit-menu-item-danger')}
              aria-disabled={entry.disabled ? 'true' : undefined}
              aria-checked={entry.checked === undefined ? undefined : entry.checked}
              aria-haspopup={hasSub ? 'menu' : undefined}
              aria-expanded={hasSub ? sub?.id === entry.id : undefined}
              data-open={sub?.id === entry.id ? '' : undefined}
              onClick={(event) => activate(entry, event.currentTarget)}
              onPointerEnter={(event) => {
                const el = event.currentTarget;
                if (event.pointerType === 'mouse') el.focus({ preventScroll: true });
                clearTimeout(hoverTimer.current);
                if (hasSub) hoverTimer.current = setTimeout(() => openSub(entry, el), SUBMENU_HOVER_MS);
                else if (sub) hoverTimer.current = setTimeout(() => setSub(null), SUBMENU_HOVER_MS);
              }}
              onFocus={() => {
                if (sub && sub.id !== entry.id) setSub(null);
              }}
              data-index={index}
            >
              <span class="kit-menu-icon" aria-hidden="true">
                {entry.checked ? <Icon name="check" size={16} /> : null}
                {!entry.checked && entry.icon ? <Icon name={entry.icon} size={16} /> : null}
              </span>
              <span class="kit-menu-label">
                <span>{entry.label}</span>
                {entry.hint ? <span class="kit-menu-hint">{entry.hint}</span> : null}
              </span>
              {entry.shortcut ? <kbd class="kit-menu-shortcut">{entry.shortcut}</kbd> : null}
              {hasSub ? <Icon name="chevron-right" size={16} class="opacity-60" /> : null}
            </button>
          );
        })}
      </Popover>
      {subItem?.items && sub ? (
        <Menu
          nested
          anchor={sub.anchor}
          open
          entries={subItem.items}
          label={subItem.label}
          placement="right-start"
          onClose={(reason) => {
            const from = sub.anchor;
            setSub(null);
            if (reason === 'select' || reason === 'outside' || reason === 'tab') onClose(reason);
            else from.focus();
          }}
        />
      ) : null}
    </>
  );
}

export interface MenuButtonProps {
  entries: readonly MenuEntry[];
  /** Spoken name; also the tooltip of an icon-only button. */
  label: string;
  icon?: IconName;
  variant?: ButtonVariant;
  size?: ButtonSize;
  placement?: Placement;
  /** Visible text. Without it the button shows only the icon. */
  children?: ComponentChildren;
  class?: string;
  disabled?: boolean;
}

/** A button that opens a menu ("More", "Sort by …"). */
export function MenuButton({ entries, label, icon = 'more', variant, size, placement, children, class: className, disabled }: Readonly<MenuButtonProps>) {
  const [open, setOpen] = useState(false);
  const [focusItem, setFocusItem] = useState<'first' | 'last'>('first');
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const shared = {
    ref: trigger,
    'aria-haspopup': 'menu' as const,
    'aria-expanded': open,
    'aria-controls': open ? menuId : undefined,
    disabled,
    onClick: () => {
      setFocusItem('first');
      setOpen((was) => !was);
    },
    onKeyDown: (event: TargetedKeyboardEvent<HTMLButtonElement>) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setFocusItem(event.key === 'ArrowUp' ? 'last' : 'first');
        setOpen(true);
      }
    },
  };
  return (
    <>
      {children ? (
        <Button {...shared} variant={variant} size={size} icon={icon === 'more' ? undefined : icon} iconRight="chevron-down" class={className}>
          {children}
        </Button>
      ) : (
        <IconButton {...shared} icon={icon} label={label} variant={variant} size={size} class={className} pressed={undefined} />
      )}
      <Menu anchor={trigger.current} open={open} onClose={() => setOpen(false)} entries={entries} label={label} placement={placement} focusItem={focusItem} />
    </>
  );
}

/** A context menu opened at the pointer (right click, long press, or the menu key). */
export function useContextMenu(): {
  openAt: (point: { x: number; y: number }, entries: readonly MenuEntry[], label: string) => void;
  openFrom: (el: HTMLElement, entries: readonly MenuEntry[], label: string) => void;
  element: ComponentChildren;
} {
  const [state, setState] = useState<{ anchor: VirtualElement | HTMLElement; entries: readonly MenuEntry[]; label: string } | null>(null);
  return {
    openAt: (point, entries, label) => setState({ anchor: pointAnchor(point.x, point.y), entries, label }),
    openFrom: (el, entries, label) => setState({ anchor: el, entries, label }),
    element: state ? (
      <Menu open anchor={state.anchor} entries={state.entries} label={state.label} onClose={() => setState(null)} />
    ) : null,
  };
}
