// Error text for the pickers: the server's own words when it answered (it
// explains, e.g. "KLIPY is not configured"), otherwise a plain fallback, since
// a failure without a response carries only a code.

/** The HTTP status of a failed request, if it got that far. */
export function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

export function errorText(error: unknown, fallback: string): string {
  if (statusOf(error) !== undefined && error instanceof Error && error.message) return error.message;
  return fallback;
}
