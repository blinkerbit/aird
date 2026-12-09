// The public entry for data sources: web/src/apps/<id>/source.ts imports this
// (plus contracts and lib) and exports its SourceDef as `default`. Sources run
// in the engine worker, so they never import the kit, Preact or the shell.
export type * from './source-def';
export { EMPTY_SET } from './source-def';
export { EngineError } from './errors';
export type { Http, RequestOptions } from './http';
export { applyPatch } from './patch';
export type { Comparator, DataRecord, Where } from './types';
