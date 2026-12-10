// UI-level types shared by sections, the kit and the shell.
import type { EntityRef } from './wire.generated';

/** An i18n message key, '<namespace>.<name>'. The namespace is 'core' or a section id. */
export type MessageKey = `${string}.${string}`;

/** A name from the kit's icon set (web/src/kit/icons); narrowed to that set once the kit lands. */
// eslint-disable-next-line sonarjs/redundant-type-aliases -- names a concept sections share
export type IconName = string;

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'error';

/** A short message at the bottom of the screen. Text is already translated. */
export interface ToastAction {
  label: string;
  run: () => void | Promise<void>;
}

export interface ToastOptions {
  message: string;
  tone?: Tone;
  /** One extra button, for example "View". */
  action?: ToastAction;
  /** More buttons after `action`, such as a calendar alert's Join and Snooze. Two buttons in all at most. */
  actions?: readonly ToastAction[];
  /** Shows an Undo button; called once if the person presses it. */
  undo?: () => void | Promise<void>;
  /** Defaults to 5 s, or 8 s when there is an undo. 0 keeps it until closed. */
  timeoutMs?: number;
}

/** One entry in the notification centre. */
export interface NotificationItem {
  id: string;
  kind: string;
  title: string;
  body?: string;
  url?: string;
  at: number;
  read: boolean;
  entity?: EntityRef;
}
