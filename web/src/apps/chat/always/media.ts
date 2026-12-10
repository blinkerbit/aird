// Whether the window is wide enough for the dock (the old dock's 1024 px).
import { useSignal } from '@preact/signals';
import { useEffect } from 'preact/hooks';

const QUERY = '(min-width: 1024px)';

export function useWide(): boolean {
  const wide = useSignal(typeof matchMedia === 'function' && matchMedia(QUERY).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return undefined;
    const list = matchMedia(QUERY);
    const update = (): void => {
      wide.value = list.matches;
    };
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, []);
  return wide.value;
}
