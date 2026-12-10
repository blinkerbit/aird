// Running an action: ask first when it says so, show that it is working, then
// a toast with its message and Undo, or what went wrong.
import { signal } from '@preact/signals';
import type { ActionContext, ActionDef } from '@contracts/actions';
import { confirmDialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { actionContext, applies, ensureAction } from './registry';

/** Ids of actions running now: their buttons show a spinner. */
export const runningActions = signal<ReadonlySet<string>>(new Set());

function setRunning(id: string, running: boolean): void {
  const next = new Set(runningActions.value);
  if (running) next.add(id);
  else next.delete(id);
  runningActions.value = next;
}

function reason(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message) return error.message;
  return t('core.error.generic');
}

/** Run an action. Resolves true when it ran (false: it didn't apply, was declined, or failed). */
export async function runAction(def: ActionDef, ctx: ActionContext = actionContext.value): Promise<boolean> {
  if (!applies(def, ctx) || runningActions.value.has(def.id)) return false;
  if (def.confirm) {
    const ok = await confirmDialog({
      title: t(def.label),
      body: t(def.confirm),
      confirmLabel: t(def.label),
      ...(def.danger ? { danger: true } : {}),
    });
    if (!ok) return false;
  }
  setRunning(def.id, true);
  try {
    const result = await def.run(ctx);
    if (result?.message || result?.undo) {
      toast({ message: result.message ?? t(def.label), tone: 'success', ...(result.undo ? { undo: result.undo } : {}) });
    }
    return true;
  } catch (error) {
    toast({ message: t('core.action.failed', { action: t(def.label), reason: reason(error) }), tone: 'error' });
    return false;
  } finally {
    setRunning(def.id, false);
  }
}

/**
 * Run an action by id, also another section's ('share.create' from Files): loads
 * that section's actions first when nobody has yet. Resolves false when no
 * section the person may use has it, and otherwise as runAction does.
 */
export async function runActionById(id: string, ctx: ActionContext = actionContext.value): Promise<boolean> {
  const def = await ensureAction(id);
  return def ? runAction(def, ctx) : false;
}
