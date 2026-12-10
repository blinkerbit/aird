// Dropping files on a conversation stages them in its composer.
import { useSignal, type Signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { droppedFiles, isFileDrag } from './clipboard';

/** Watches an element for file drags; true while files hover over it. */
export function useFileDrop(target: { readonly current: HTMLElement | null }, onFiles: (files: File[]) => void): Signal<boolean> {
  const over = useSignal(false);
  const handler = useRef(onFiles);
  handler.current = onFiles;
  useEffect(() => {
    const el = target.current;
    if (!el) return undefined;
    let depth = 0;
    const enter = (event: DragEvent): void => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      depth += 1;
      over.value = true;
    };
    const move = (event: DragEvent): void => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const leave = (event: DragEvent): void => {
      if (!isFileDrag(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) over.value = false;
    };
    const drop = (event: DragEvent): void => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      depth = 0;
      over.value = false;
      void droppedFiles(event.dataTransfer).then((files) => {
        if (files.length) handler.current(files);
      });
    };
    el.addEventListener('dragenter', enter);
    el.addEventListener('dragover', move);
    el.addEventListener('dragleave', leave);
    el.addEventListener('drop', drop);
    return () => {
      el.removeEventListener('dragenter', enter);
      el.removeEventListener('dragover', move);
      el.removeEventListener('dragleave', leave);
      el.removeEventListener('drop', drop);
    };
  }, [target]);
  return over;
}
