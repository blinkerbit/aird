// The open calendar screen's verbs, for keyboard actions and the command bar
// (they load apart from the screen).
import { signal } from '@preact/signals';
import type { View } from './range';

export interface ScreenVerbs {
  today(): void;
  step(direction: -1 | 1): void;
  view(view: View): void;
  newEvent(): void;
  print(): void;
  refresh(): Promise<void>;
}

export const screen = signal<ScreenVerbs | null>(null);
