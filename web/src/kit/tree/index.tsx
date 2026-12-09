// A tree (folders, mailboxes, list outlines) with the ARIA tree keyboard:
// Up/Down move, Right opens or enters, Left closes or goes to the parent,
// Home/End, type-ahead, and * opens every sibling.
import type { ComponentChildren, TargetedKeyboardEvent } from 'preact';
import { useRef } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { cx } from '../cx';
import { typeahead } from '../focus';
import { Icon } from '../icons';

export interface TreeNode {
  id: string;
  /** Already translated, or user content. */
  label: string;
  icon?: IconName;
  badge?: number | string;
  children?: readonly TreeNode[];
  /** Children exist but are not loaded yet (onExpand loads them). */
  hasChildren?: boolean;
  disabled?: boolean;
}

export interface TreeProps {
  nodes: readonly TreeNode[];
  label: string;
  expanded: ReadonlySet<string>;
  onExpandedChange: (expanded: ReadonlySet<string>) => void;
  selected: string | null;
  onSelect: (id: string) => void;
  /** Extra controls at the end of a row (shown on hover and focus). */
  actions?: (node: TreeNode) => ComponentChildren;
  onContextMenu?: (node: TreeNode, at: { x: number; y: number } | HTMLElement) => void;
  class?: string;
}

interface Flat {
  node: TreeNode;
  level: number;
  parent: string | null;
  setSize: number;
  position: number;
}

function flatten(nodes: readonly TreeNode[], expanded: ReadonlySet<string>, level = 1, parent: string | null = null, out: Flat[] = []): Flat[] {
  nodes.forEach((node, index) => {
    out.push({ node, level, parent, setSize: nodes.length, position: index + 1 });
    if (node.children?.length && expanded.has(node.id)) flatten(node.children, expanded, level + 1, node.id, out);
  });
  return out;
}

function hasKids(node: TreeNode): boolean {
  return !!node.children?.length || !!node.hasChildren;
}

export function Tree({ nodes, label, expanded, onExpandedChange, selected, onSelect, actions, onContextMenu, class: className }: Readonly<TreeProps>) {
  const root = useRef<HTMLUListElement>(null);
  const flat = flatten(nodes, expanded);
  const selectedVisible = flat.some((row) => row.node.id === selected);
  const focusId = (id: string) => root.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`)?.focus();

  const setOpen = (id: string, open: boolean) => {
    const next = new Set(expanded);
    if (open) next.add(id);
    else next.delete(id);
    onExpandedChange(next);
  };

  const go = (index: number) => {
    const target = flat[index];
    if (target) focusId(target.node.id);
  };
  const expandSiblings = (row: Flat) => {
    const next = new Set(expanded);
    for (const sibling of flat) if (sibling.parent === row.parent && hasKids(sibling.node)) next.add(sibling.node.id);
    onExpandedChange(next);
  };

  const choose = (node: TreeNode) => {
    if (!node.disabled) onSelect(node.id);
  };

  // Each handler returns false when it leaves the key alone.
  const keyHandlers: Record<string, (row: Flat, at: number) => boolean | void> = {
    ArrowDown: (_, at) => go(Math.min(at + 1, flat.length - 1)),
    ArrowUp: (_, at) => go(Math.max(at - 1, 0)),
    Home: () => go(0),
    End: () => go(flat.length - 1),
    ArrowRight: ({ node }, at) => {
      if (!hasKids(node)) return false;
      if (expanded.has(node.id)) go(at + 1);
      else setOpen(node.id, true);
    },
    ArrowLeft: ({ node, parent }) => {
      if (hasKids(node) && expanded.has(node.id)) setOpen(node.id, false);
      else if (parent) focusId(parent);
      else return false;
    },
    Enter: ({ node }) => choose(node),
    ' ': ({ node }) => choose(node),
    '*': (row) => expandSiblings(row),
    ContextMenu: ({ node }) => {
      const el = document.activeElement;
      if (!onContextMenu || !(el instanceof HTMLElement)) return false;
      onContextMenu(node, el);
    },
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLUListElement>) => {
    const at = flat.findIndex((row) => row.node.id === (document.activeElement as HTMLElement | null)?.dataset.node);
    const row = flat[at];
    if (!row) return;
    const handler = keyHandlers[event.key];
    if (handler) {
      if (handler(row, at) !== false) event.preventDefault();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const jump = typeahead(
      flat.map((item) => item.node.label),
      event.key,
      at,
    );
    if (jump === null) return;
    event.preventDefault();
    go(jump);
  };

  return (
    <ul ref={root} role="tree" aria-label={label} class={cx('kit-tree', className)} onKeyDown={onKeyDown}>
      {flat.map((row, index) => {
        const { node, level } = row;
        const isOpen = expanded.has(node.id);
        const isSelected = node.id === selected;
        const tabbable = isSelected || (!selectedVisible && index === 0);
        return (
          <li
            key={node.id}
            role="treeitem"
            data-node={node.id}
            aria-level={level}
            aria-setsize={row.setSize}
            aria-posinset={row.position}
            aria-expanded={hasKids(node) ? isOpen : undefined}
            aria-selected={isSelected}
            aria-disabled={node.disabled ? 'true' : undefined}
            tabIndex={tabbable ? 0 : -1}
            class={cx('kit-tree-row', isSelected && 'kit-tree-row-selected')}
            style={{ paddingInlineStart: `calc(${level - 1} * 1rem + 0.25rem)` }}
            onClick={() => {
              if (!node.disabled) onSelect(node.id);
            }}
            onContextMenu={(event) => {
              if (!onContextMenu) return;
              event.preventDefault();
              onContextMenu(node, { x: event.clientX, y: event.clientY });
            }}
          >
            {hasKids(node) ? (
              <span
                class="kit-tree-toggle"
                aria-hidden="true"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpen(node.id, !isOpen);
                }}
              >
                <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={14} />
              </span>
            ) : (
              <span class="kit-tree-toggle" aria-hidden="true" />
            )}
            {node.icon ? <Icon name={node.icon} size={16} class="opacity-80" /> : null}
            <span class="kit-tree-label">{node.label}</span>
            {node.badge ? <span class="kit-tree-badge">{node.badge}</span> : null}
            {actions ? (
              <span class="kit-tree-actions" onClick={(event) => event.stopPropagation()}>
                {actions(node)}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
