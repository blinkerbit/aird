// Dialogs that actions open (they run outside any component): a promise
// resolves with what the person picked, or null when they closed it.
import { Fragment, type ComponentChildren } from 'preact';
import { signal } from '@preact/signals';
import { useEffect, useMemo } from 'preact/hooks';

interface Open {
  readonly id: number;
  readonly node: () => ComponentChildren;
}

const open = signal<readonly Open[]>([]);
let next = 1;

/** Show a dialog; `render` gets the function that closes it with a value. */
export function ask<T>(render: (done: (value: T | null) => void) => ComponentChildren): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const id = next++;
    const done = (value: T | null) => {
      open.value = open.value.filter((item) => item.id !== id);
      resolve(value);
      pickHost();
    };
    open.value = [...open.value, { id, node: () => render(done) }];
  });
}

interface Host {
  readonly token: object;
  live: boolean;
}

// Two Mail tiles can be open: only one of them shows the dialogs. It stays the
// same while a dialog is open; otherwise the focused tile takes over (a tile
// hidden behind a maximised one could not show a dialog).
const hosts: Host[] = [];
const host = signal<object | null>(null);

function pickHost(): void {
  const keep = hosts.find((item) => item.token === host.peek());
  if (keep && (keep.live || open.peek().length)) return;
  host.value = (hosts.find((item) => item.live) ?? keep ?? hosts[0])?.token ?? null;
}

/** True for the one Mail screen that mounts MailDialogs. */
export function useDialogHost(live: boolean): boolean {
  const token = useMemo(() => ({}), []);
  useEffect(() => {
    const found = hosts.find((item) => item.token === token);
    if (found) found.live = live;
    else hosts.push({ token, live });
    pickHost();
  }, [live]);
  useEffect(
    () => () => {
      const at = hosts.findIndex((item) => item.token === token);
      if (at !== -1) hosts.splice(at, 1);
      if (host.peek() === token) host.value = null;
      pickHost();
    },
    [],
  );
  return host.value === token;
}

/** Mounted once: by the Mail screen that useDialogHost picks, or by Mail's settings. */
export function MailDialogs() {
  return (
    <>
      {open.value.map((item) => (
        <Fragment key={item.id}>{item.node()}</Fragment>
      ))}
    </>
  );
}
