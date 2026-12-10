// A failed request in words for the person. GitLab calls fail as GitlabError
// (data/http.ts); the folder listing goes through the engine (EngineError).
import { isEngineError } from '@engine';
import type { MessageKey } from '@contracts/ui';
import { t } from '@shell';
import { GitlabError, type GitlabFailure } from '../data/http';

/** Failures that have words of their own; the rest say what the server said. */
const WORDS: Partial<Record<GitlabFailure, MessageKey>> = {
  no_token: 'gitlab.error.noToken',
  token_rejected: 'gitlab.error.tokenRejected',
  disabled: 'gitlab.error.disabled',
  session: 'gitlab.error.session',
  signed_out: 'gitlab.error.signedOut',
  offline: 'gitlab.error.offline',
  timeout: 'gitlab.error.timeout',
  rate_limited: 'gitlab.error.rateLimited',
  too_large: 'gitlab.error.tooLarge',
  bad_reply: 'gitlab.error.badReply',
  aborted: 'gitlab.error.aborted',
};

function gitlabReason(error: GitlabError): string {
  const key = WORDS[error.failure];
  if (key) return t(key);
  if (error.failure === 'server') return error.detail ? t('gitlab.error.serverSaid', { detail: error.detail }) : t('gitlab.error.server');
  if (error.failure === 'unavailable') return error.detail ? t('gitlab.error.unavailableSaid', { detail: error.detail }) : t('gitlab.error.unavailable');
  return error.detail || t('core.error.generic');
}

/** A short reason: offline, no token, not allowed, or what the server said. */
export function errorReason(error: unknown): string {
  if (error instanceof GitlabError) return gitlabReason(error);
  if (isEngineError(error, 'offline') || isEngineError(error, 'timeout')) return t('gitlab.error.offline');
  if (isEngineError(error, 'forbidden')) return t('gitlab.error.folderForbidden');
  if (isEngineError(error, 'not_found')) return t('gitlab.error.folderMissing');
  if (error instanceof Error && error.message) return error.message;
  return t('core.error.generic');
}

/** Retrying can't help until the person does something first (add a token, sign in, reload). */
export function needsPerson(error: unknown): boolean {
  if (!(error instanceof GitlabError)) return false;
  return ['no_token', 'token_rejected', 'disabled', 'session', 'signed_out'].includes(error.failure);
}
