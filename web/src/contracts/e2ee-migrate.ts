// A section's move of the person's own plain data to end-to-end, after they
// turn encryption on (docs/e2ee-format.md §11). A section names its migration
// in its manifest (`e2eeMigrate`); lib/e2ee runs them (lib/e2ee/migrate.ts).
// Types only, so manifests can name them without loading lib/e2ee.

export interface MigrateContext {
  /** Aborted on sign-out, a removed device or a page leaving; stop between batches. */
  readonly signal: AbortSignal;
  /** What the last run saved with progress(), or null the first time. */
  readonly saved: Readonly<Record<string, unknown>> | null;
  /** Report a confirmed batch: counts for the screen, `note` for resuming. */
  progress(done: number, total: number | null, note?: Readonly<Record<string, unknown>>): Promise<void>;
}

export type Migration = (ctx: MigrateContext) => Promise<void>;

/** Loads a section's migration only when it has work to do. */
export type MigrationLoader = () => Promise<{ readonly default: Migration }>;
