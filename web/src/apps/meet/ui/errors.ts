// Turning a failed request into words for the person.
import { isEngineError } from '@engine';
import { t } from '@shell';
import { TagError } from '@shell/parts/tags';

/** A short reason: offline, not allowed, or what the server said. */
export function errorReason(error: unknown): string {
  if (isEngineError(error, 'offline') || isEngineError(error, 'timeout')) return t('meet.error.offline');
  if (isEngineError(error, 'forbidden')) return t('meet.error.forbidden');
  if (error instanceof TagError) return t('meet.dialog.tagFailed', { name: error.tag });
  if (error instanceof Error && error.message) return error.message;
  return t('core.error.generic');
}

/** The meeting is not there for this person: deleted, never shared with them, or a wrong link. */
export function isMissing(error: unknown): boolean {
  return isEngineError(error, 'forbidden') || isEngineError(error, 'not_found');
}
