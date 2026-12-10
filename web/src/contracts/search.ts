// Every section can answer global search (the command bar, the Today screen,
// the person page) through one of these.
import type { QueryNode } from './query';
import type { IconName, MessageKey } from './ui';
import type { EntityRef, PersonRef } from './wire.generated';

export interface SearchHit {
  ref: EntityRef;
  /** Already translated or user content. */
  title: string;
  subtitle?: string;
  icon?: IconName;
  /** Time of the item (ms since the epoch), for sorting and display. */
  at?: number;
  /** Higher is better; providers scale to 0..1. */
  score?: number;
  /** For hits that are people (ref.kind 'person'): their address, Aird username, name and picture, as known. */
  person?: PersonRef;
}

export interface SearchProvider {
  id: string;
  section: string;
  label: MessageKey;
  /**
   * Find items. `query` is the parsed tree (null when the text did not parse);
   * `text` is what was typed. Must stop work when `signal` aborts.
   */
  search(
    query: QueryNode | null,
    text: string,
    opts: { limit: number; signal: AbortSignal },
  ): Promise<readonly SearchHit[]>;
}
