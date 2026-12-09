import type { Ref } from 'preact';

/** One ref callback that feeds several refs (an inner one and the caller's). */
export function mergeRefs<T>(...refs: ReadonlyArray<Ref<T> | null | undefined>): (value: T | null) => void {
  return (value) => {
    for (const ref of refs) {
      if (typeof ref === 'function') ref(value);
      else if (ref) (ref as { current: T | null }).current = value;
    }
  };
}
