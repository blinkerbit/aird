// Moving a person's own plain data to end-to-end (docs/e2ee-format.md §11),
// one section at a time, after they turn encryption on. Each section writes
// its own migration (apps/<id>/e2ee/migrate.ts, default export a Migration)
// and names it in its manifest (`e2eeMigrate`); the shell hands those to
// registerMigrations, and this file runs them in order, keeps progress on the
// server (/api/keys/migrations, so it resumes after a reload or on another
// device) and says how far it got (migrationStatus).
//
// A migration seals the section's items in batches of about 50, PUTs them
// with If-Match, and calls ctx.progress() after each confirmed batch: the
// server deletes the plain copies in the same transaction. It must be safe to
// run again from any point (items already sealed are skipped).
//
// One run at a time. Sections asked for while a run is going (an opt-in, a
// section asked to run again, sections registered late) are queued and run
// right after it.
import { signal, type ReadonlySignal } from '@preact/signals';
import { keysRequest } from './api';
import type { MigrateContext, Migration, MigrationLoader } from '@contracts/e2ee-migrate';
import { stateSignal } from './account/session';

export type { MigrateContext, Migration };

type Loader = MigrationLoader;
type Loaders = Readonly<Record<string, Loader>>;

/** Section id → its migration, from the sections' manifests (registerMigrations), in their order. */
const SECTIONS: Record<string, Loader> = {};

/**
 * The sections' migrations (the shell passes each manifest's `e2eeMigrate`).
 * New ones run at once when encryption is on, or with the next run otherwise.
 */
export function registerMigrations(loaders: Loaders): void {
  const added = Object.keys(loaders).filter((name) => !Object.hasOwn(SECTIONS, name));
  for (const [name, load] of Object.entries(loaders)) SECTIONS[name] = load;
  if (added.length) void runMigrations(added);
}

export interface MigrationStatus {
  readonly running: boolean;
  /** Section being moved now, or null. */
  readonly section: string | null;
  readonly done: number;
  readonly total: number | null;
  readonly failed: readonly string[];
  /** Every section is done. */
  readonly finished: boolean;
}

const IDLE: MigrationStatus = { running: false, section: null, done: 0, total: null, failed: [], finished: false };
const status = signal<MigrationStatus>(IDLE);
export const migrationStatus: ReadonlySignal<MigrationStatus> = status;

interface ServerMigration {
  readonly state: 'todo' | 'running' | 'done';
  readonly progress?: Readonly<Record<string, unknown>> | null;
}

export interface RunOptions {
  /** Sections to run even when the server says they are done, from the start (no saved progress). */
  readonly again?: readonly string[];
}

/** What one run moves: the sections in order, and those to run from the start. */
interface Ask {
  readonly loaders: Map<string, Loader>;
  readonly again: Set<string>;
  /** The caller's own loaders (tests): "finished" then means these, not every registered section. */
  custom: boolean;
}

let running: AbortController | null = null;
/** The run going now (null when idle). */
let current: Promise<void> | null = null;
/** What was asked for during that run, and the run that will do it. */
let queued: { readonly ask: Ask; readonly done: Promise<void> } | null = null;

const isNames = (value: readonly string[] | Loaders | undefined): value is readonly string[] => Array.isArray(value);

function askFor(sections: readonly string[] | Loaders | undefined, options: RunOptions): Ask {
  const loaders = new Map<string, Loader>();
  const custom = sections !== undefined && !isNames(sections);
  if (isNames(sections)) {
    for (const name of sections) if (Object.hasOwn(SECTIONS, name)) loaders.set(name, SECTIONS[name]!);
  } else {
    for (const [name, load] of Object.entries(sections ?? SECTIONS)) loaders.set(name, load);
  }
  const again = new Set((options.again ?? []).filter((name) => loaders.has(name) || Object.hasOwn(SECTIONS, name)));
  for (const name of again) if (!loaders.has(name)) loaders.set(name, SECTIONS[name]!);
  return { loaders, again, custom };
}

/**
 * Move whatever is left, section by section (all of them, or the ones named;
 * tests pass their own loaders). Safe to call often: while a run is going the
 * sections asked for are queued, and the promise settles when the run that
 * covers them ends.
 */
export function runMigrations(sections?: readonly string[] | Loaders, options: RunOptions = {}): Promise<void> {
  if (stateSignal.value !== 'on') return Promise.resolve();
  return request(askFor(sections, options));
}

function request(ask: Ask): Promise<void> {
  if (!ask.loaders.size) return current ?? Promise.resolve();
  if (!current) return begin(ask);
  if (queued) {
    for (const [name, load] of ask.loaders) queued.ask.loaders.set(name, load);
    for (const name of ask.again) queued.ask.again.add(name);
    queued.ask.custom &&= ask.custom;
    return queued.done;
  }
  // Settles either way, so a run that threw can't leave the queue stuck.
  const after = current.catch(() => undefined);
  const entry: { ask: Ask; done: Promise<void> } = {
    ask,
    done: after.then(() => {
      // Dropped by stopMigrations (sign-out), or already taken: nothing to do here.
      if (queued !== entry) return;
      queued = null;
      if (stateSignal.value !== 'on') return;
      return request(entry.ask);
    }),
  };
  queued = entry;
  return entry.done;
}

function begin(ask: Ask): Promise<void> {
  const run = runRound(ask).finally(() => {
    if (current === run) current = null;
  });
  current = run;
  return run;
}

async function runRound(ask: Ask): Promise<void> {
  const control = new AbortController();
  running = control;
  try {
    let migrations: Readonly<Record<string, ServerMigration>>;
    try {
      ({ migrations } = await keysRequest<{ migrations: Readonly<Record<string, ServerMigration>> }>('GET', '/api/keys/migrations'));
    } catch (error) {
      console.warn('aird e2ee: could not read what is left to move (tried again at the next start)', error);
      return;
    }
    const outcome = await moveSections(ask, migrations, control.signal);
    if (!outcome) return;
    const { moved, failed } = outcome;
    const all = ask.custom ? [...ask.loaders.keys()] : Object.keys(SECTIONS);
    const finished = failed.length === 0 && all.every((name) => moved.has(name) || (migrations[name]?.state === 'done' && !ask.again.has(name)));
    status.value = { running: false, section: null, done: 0, total: null, failed, finished };
  } finally {
    if (running === control) running = null;
    if (control.signal.aborted) status.value = { ...status.value, running: false, section: null };
  }
}

/** Each asked-for section not done yet (or asked for again), in order; null when stopped. */
async function moveSections(ask: Ask, migrations: Readonly<Record<string, ServerMigration>>, abort: AbortSignal): Promise<{ moved: Set<string>; failed: string[] } | null> {
  const moved = new Set<string>();
  const failed: string[] = [];
  for (const [section, load] of ask.loaders) {
    if (abort.aborted) return null;
    const again = ask.again.has(section);
    const known = migrations[section];
    if (known?.state === 'done' && !again) continue;
    status.value = { ...status.value, running: true, section, done: 0, total: null };
    try {
      await runOne(section, load, again ? null : (known?.progress ?? null), abort);
      moved.add(section);
    } catch (error) {
      if (abort.aborted) return null;
      failed.push(section);
      console.warn(`aird e2ee: moving ${section} to end-to-end stopped (tried again at the next start)`, error);
    }
  }
  return { moved, failed };
}

async function runOne(section: string, load: Loader, saved: Readonly<Record<string, unknown>> | null, abort: AbortSignal): Promise<void> {
  const put = (state: ServerMigration['state'], progress: Readonly<Record<string, unknown>> | null) =>
    keysRequest('PUT', `/api/keys/migrations/${encodeURIComponent(section)}`, { state, progress });
  const { default: migrate } = await load();
  let last = saved;
  await put('running', last);
  await migrate({
    signal: abort,
    saved,
    progress: async (done, total, note) => {
      status.value = { ...status.value, section, done, total };
      last = { ...(note ?? last ?? {}), done, total };
      await put('running', last);
    },
  });
  if (!abort.aborted) await put('done', last);
}

/** Stop a run and drop what was queued (sign-out, removed device). */
export function stopMigrations(): void {
  running?.abort();
  running = null;
  queued = null;
  status.value = IDLE;
}
