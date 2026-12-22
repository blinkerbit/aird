// Where a kind's old keys come from (format §6.4): chat registers how to get
// a conversation's old P-256 key (setLegacyKeySource), and epoch 1 seals it
// as epoch 0. Looked up when an epoch is made, not when a handle is made, so
// handles made before chat registered it (the grants worker's) use it too.

export type LegacyKeySource = (spaceId: string) => Promise<Uint8Array | null>;

const sources = new Map<string, LegacyKeySource>();

const kindOf = (spaceId: string) => spaceId.slice(0, spaceId.indexOf(':'));

/** Where a kind's old keys come from ('chat': the old conversation key, 32 bytes); null forgets it. */
export function setLegacyKeySource(kind: string, source: LegacyKeySource | null): void {
  if (source) sources.set(kind, source);
  else sources.delete(kind);
}

/** The registered source for a space's kind, bound to that space, or null. */
export function legacySourceFor(spaceId: string): (() => Promise<Uint8Array | null>) | null {
  const source = sources.get(kindOf(spaceId));
  return source ? () => source(spaceId) : null;
}

/** Whether a kind's epoch 1 waits for its legacy hook (chat, until builder D registers it). */
export function needsLegacySource(kind: string): boolean {
  return kind === 'chat' && !sources.has(kind);
}
