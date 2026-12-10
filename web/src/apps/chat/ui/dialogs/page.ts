// Page-level effects the dialogs ask for, in one place so tests can stand in.

/** Reload the page (after restoring the chat key, the engine starts over). */
export function reloadPage(): void {
  globalThis.location.reload();
}
