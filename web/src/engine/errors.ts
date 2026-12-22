// One error type for everything the engine does. It carries a code the UI can
// act on ('offline', 'auth_expired', …), and turns into plain data to cross from
// the engine's worker to the page (class identity doesn't survive that).
import type { EngineErrorCode, EngineErrorInfo } from './types';

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly status: number | undefined;
  readonly retryAfter: number | undefined;
  readonly gateway: string | undefined;
  readonly jmapType: string | undefined;
  readonly reason: string | undefined;
  readonly items: EngineErrorInfo['items'];

  constructor(info: Omit<EngineErrorInfo, 'message'> & { readonly message?: string }) {
    super(info.message ?? info.jmapType ?? info.gateway ?? info.code);
    this.name = 'EngineError';
    this.code = info.code;
    this.status = info.status;
    this.retryAfter = info.retryAfter;
    this.gateway = info.gateway;
    this.jmapType = info.jmapType;
    this.reason = info.reason;
    this.items = info.items;
  }

  toInfo(): EngineErrorInfo {
    const info: { -readonly [K in keyof EngineErrorInfo]: EngineErrorInfo[K] } = { code: this.code, message: this.message };
    if (this.status !== undefined) info.status = this.status;
    if (this.retryAfter !== undefined) info.retryAfter = this.retryAfter;
    if (this.gateway !== undefined) info.gateway = this.gateway;
    if (this.jmapType !== undefined) info.jmapType = this.jmapType;
    if (this.reason !== undefined) info.reason = this.reason;
    if (this.items !== undefined) info.items = this.items;
    return info;
  }

  static fromInfo(info: EngineErrorInfo): EngineError {
    return new EngineError(info);
  }

  /** Any thrown value as an EngineError ('aborted' for aborts, 'internal' otherwise). */
  static from(error: unknown): EngineError {
    if (error instanceof EngineError) return error;
    if (isAbort(error)) return new EngineError({ code: 'aborted', message: 'Stopped.' });
    const message = error instanceof Error ? error.message : String(error);
    return new EngineError({ code: 'internal', message });
  }
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

export function isEngineError(error: unknown, code?: EngineErrorCode): error is EngineError {
  return error instanceof EngineError && (code === undefined || error.code === code);
}

/** Worth trying again later without asking the person. */
export function isTransient(code: EngineErrorCode): boolean {
  return code === 'offline' || code === 'timeout' || code === 'rate_limited' || code === 'unavailable' || code === 'internal';
}
