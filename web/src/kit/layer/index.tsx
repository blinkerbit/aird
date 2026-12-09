// Fixed layers above the page, ordered by the --layer-* tokens. Floating things
// (popovers, toasts, tooltips) render into one of these through a portal, so a
// section's overflow or stacking never clips them.
//
// Modal dialogs use the browser's top layer (<dialog>.showModal()), which paints
// above every z-index and makes the rest of the page inert. So while a modal is
// open, the layers move inside it: a menu, date picker or toast shown then stays
// visible and can still be pressed.
import { signal } from '@preact/signals';
import { createPortal } from 'preact';
import type { ComponentChildren } from 'preact';

export type LayerName = 'popover' | 'sheet' | 'toast' | 'call' | 'tooltip';

/** Where layers live while modal dialogs are open, innermost last. */
const modalHosts = signal<readonly HTMLElement[]>([]);

/** Called by the kit's Dialog once it is shown; returns the call to make when it closes. */
export function pushModalHost(host: HTMLElement): () => void {
  modalHosts.value = [...modalHosts.value, host];
  return () => {
    modalHosts.value = modalHosts.value.filter((item) => item !== host);
  };
}

const roots = new WeakMap<HTMLElement, Map<LayerName, HTMLElement>>();

export function layerRoot(name: LayerName, host: HTMLElement = document.body): HTMLElement {
  let byName = roots.get(host);
  if (!byName) {
    byName = new Map();
    roots.set(host, byName);
  }
  let root = byName.get(name);
  if (!root?.isConnected) {
    root = document.createElement('div');
    root.dataset.layer = name;
    root.className = 'kit-layer';
    root.style.zIndex = `var(--layer-${name})`;
    host.appendChild(root);
    byName.set(name, root);
  }
  return root;
}

export function Layer({ name, children }: Readonly<{ name: LayerName; children: ComponentChildren }>) {
  const host = modalHosts.value.at(-1) ?? document.body;
  return createPortal(children, layerRoot(name, host));
}
