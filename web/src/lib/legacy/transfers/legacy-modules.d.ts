// Types for the kept transfer engine in aird/static/js, imported through @legacy.
// The classic scripts put their API on globalThis when they run (see engine.ts);
// only the core helpers are ES modules with exports.

declare module '@legacy/core/http.js' {
  export function apiFetch(url: string | URL, options?: RequestInit): Promise<Response>;
}

declare module '@legacy/core/xsrf.js' {
  export function getXSRFToken(): string;
}

declare module '@legacy/core/download.js' {
  export function saveBlob(blob: Blob, filename: string): Promise<void>;
}

declare module '@legacy/core/net-utils.js' {
  export function isRetryableError(error: unknown): boolean;
  export function isPauseError(error: unknown): boolean;
  export function chunkRangeCovered(index: number, chunkBytes: number, total: number, ranges: readonly (readonly [number, number])[]): boolean;
}

declare module '@legacy/core/format.js' {
  export function formatBytes(bytes: number): string;
}

declare module '@legacy/core/dom-safe.js' {
  export function escapeHtml(text: string): string;
  export function escapeCssAttrValue(text: string): string;
}

// Classic scripts, loaded for what they put on globalThis.
declare module '@legacy/transfer-engine/scheduler.js';
declare module '@legacy/transfer-background.js';
declare module '@legacy/file-transfer-http.js';
declare module '@legacy/transfer-manager.js';
declare module '@legacy/download-manager.js';
