// Whether the command bar is open. Kept apart from the bar itself, which loads
// on demand (prefetched once the page is idle) to keep the first load small.
import { signal } from '@preact/signals';

export const commandBar = signal<{ readonly open: boolean; readonly text: string }>({ open: false, text: '' });

export function openCommandBar(text = ''): void {
  commandBar.value = { open: true, text };
}

export function closeCommandBar(): void {
  commandBar.value = { ...commandBar.value, open: false };
}
