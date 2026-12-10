// Dropping files on a conversation stages them in its composer (folders are
// skipped; pictures get tidy names, as when pasted).
import type { Signal } from '@preact/signals';
import { useFileDrop as useDrop } from '@kit/drop';
import { tidyImage } from './clipboard';

/** Watches an element for file drags; true while files hover over it. */
export function useFileDrop(target: { readonly current: HTMLElement | null }, onFiles: (files: File[]) => void): Signal<boolean> {
  return useDrop(target, (dropped) => {
    void Promise.all(dropped.map((one) => tidyImage(one.file))).then(onFiles);
  });
}
