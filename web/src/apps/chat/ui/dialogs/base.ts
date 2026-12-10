// Types the chat dialogs share with their host (host.tsx). Types only: the
// host stays small because nothing here runs.

/** What every chat dialog gets from the host. */
export interface DialogBaseProps<R> {
  /** False once answered: the dialog animates away, then calls onClosed. */
  readonly open: boolean;
  /** Answer the opener. Only the first answer counts. */
  readonly onDone: (value: R) => void;
  /** The closing animation has finished; the host drops the dialog. */
  readonly onClosed: () => void;
}

export interface ViewerImage {
  readonly url: string;
  /** File name: the viewer's title and the download's name. */
  readonly name: string;
}

export interface ChatSearchHit {
  readonly conversationId: string;
  readonly messageId: string;
}

/** What the key backup dialog asks its host to do next: sign in to OneDrive, then open it again. */
export type KeyBackupNext = 'onedrive-sign-in' | undefined;

/** How sending to one conversation went (forward, send to chat). */
export interface Outcome {
  readonly ok: boolean;
  readonly error?: string;
}
