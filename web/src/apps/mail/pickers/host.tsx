// Dialogs that actions open (they run outside any component): a promise
// resolves with what the person picked, or null when they closed it.
import { Fragment, type ComponentChildren } from 'preact';
import { signal } from '@preact/signals';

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
    };
    open.value = [...open.value, { id, node: () => render(done) }];
  });
}

/** Mounted once by the Mail screen. */
export function MailDialogs() {
  return (
    <>
      {open.value.map((item) => (
        <Fragment key={item.id}>{item.node()}</Fragment>
      ))}
    </>
  );
}
