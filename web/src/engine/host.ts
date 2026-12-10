// The engine core behind CoreApi: what the worker exposes through Comlink, and
// what the page runs itself when there is no worker. Events go to the page on
// the port it hands over in init().
import { EngineCore, outcome } from './core/core';
import type { CoreEnv } from './core/core';
import { EngineError } from './errors';
import type { CoreApi, CoreEvent, Outcome } from './protocol';

export type { CoreEnv };

const notStarted = <T>(): Outcome<T> => ({ ok: false, error: new EngineError({ code: 'unavailable', message: 'The engine has not started.' }).toInfo() });

export function createHost(env: CoreEnv = {}): CoreApi {
  let core: EngineCore | null = null;
  let stopped = false;
  /** Events posted to the page so far (see Outcome.events). */
  let posted = 0;

  const run = async <T>(work: (started: EngineCore) => Promise<Outcome<T>>): Promise<Outcome<T>> => {
    if (!core) return notStarted<T>();
    const result = await work(core);
    if (!result.ok) return result;
    // What the call changed goes out first, then the answer says how far to read.
    core?.flushNow();
    return { ...result, events: posted };
  };

  return {
    init(config, events) {
      return outcome(async () => {
        if (core || stopped) throw new EngineError({ code: 'bad_request', message: 'The engine has already started.' });
        events.start();
        const emit = (event: CoreEvent) => {
          posted += 1;
          events.postMessage(event);
        };
        const started = await EngineCore.start(config, emit, env);
        if (stopped) {
          started.stop();
          throw new EngineError({ code: 'aborted', message: 'Stopped while starting.' });
        }
        core = started;
        return started.status;
      });
    },
    openQuery: (sub, spec) => core?.openQuery(sub, spec),
    showRange: (sub, start, end) => core?.showRange(sub, start, end),
    refresh: (sub) => core?.refresh(sub),
    watch: (sub, where, ids, properties) => core?.watch(sub, where, ids, properties),
    close: (sub) => core?.close(sub),
    change: (id, spec) => run((started) => started.change(id, spec)),
    undo: (id) => run((started) => started.undo(id)),
    retry: (id) => run((started) => started.retry(id)),
    discard: (id) => run((started) => started.discard(id)),
    keepMine: (id) => run((started) => started.keepMine(id)),
    jmap: (calls) => run((started) => started.jmap(calls)),
    jmapSession: () => run((started) => started.jmapSession()),
    upload: (op, accountId, blob) => run((started) => started.upload(op, accountId, blob)),
    download: (op, accountId, blobId, name, type) => run((started) => started.download(op, accountId, blobId, name, type)),
    cancelTransfer: (op) => core?.cancelTransfer(op),
    setXsrf: (token) => core?.setXsrf(token),
    setOnline: (online) => core?.setOnline(online),
    liveFrame: (frame) => core?.liveFrame(frame),
    liveOpen: () => core?.liveOpen(),
    liveClosed: () => core?.liveClosed(),
    presenceTopics: (topics) => core?.presenceTopics(topics),
    sendPresence: (frame) => core?.sendPresence(frame),
    resume: () => core?.resume(),
    wipe: () => run((started) => started.wipe()),
    stop() {
      stopped = true;
      core?.stop();
      core = null;
    },
  };
}
