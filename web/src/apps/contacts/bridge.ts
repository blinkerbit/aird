// The Contacts screen, as actions see it: actions are defined once for the
// whole app, so the mounted screen registers what they may open here.
import type { DialogState } from './context';
import type { Card } from './model/card';

export interface ScreenControls {
  readonly account: string;
  readonly cards: () => readonly Card[];
  readonly openDialog: (state: DialogState) => void;
  readonly focusSearch: () => void;
  readonly openCard: (id: string | null) => void;
}

let current: ScreenControls | null = null;

export function setScreen(controls: ScreenControls | null): void {
  current = controls;
}

export function screenControls(): ScreenControls | null {
  return current;
}
