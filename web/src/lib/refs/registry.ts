// Which kinds of reference this person has: every section's RefKindDef (from
// its manifest's lazy `refs` hook), for the sections they may use. The shell
// hands over the loader (web/src/shell/refs.ts); defs registered here directly
// (people, from the shell; a test's fake) count too.
//
//   const defs = await refKinds();          // all of them, loaded once
//   const lists = await kindDef('list');    // one, or undefined (section off)
//   const name = await mintName(option);    // the short name for a picked option
import { signal } from '@preact/signals';
import type { RefKind, RefKindDef, RefKindExtras, RefOption, RefToken, ResolvedRef } from '@contracts/refs';
import type { MessageKey } from '@contracts/ui';
import { onRefsConfig, refsKindLoader, refsOffLoader } from './config';

/** The section that owns each kind (its folder under web/src/apps), for "Lists is turned off for you". */
export const KIND_SECTION: Readonly<Record<RefKind, string | null>> = {
  person: null,
  // Chat groups, access tags and org groups: no one section owns them.
  group: null,
  tag: 'tags',
  list: 'lists',
  line: 'lists',
  poll: 'polls',
  meet: 'meet',
  mail: 'mail',
  event: 'calendar',
  file: 'files',
  contact: 'contacts',
};

/** Icons used before a kind's def has loaded (and for kinds without one). */
export const KIND_ICONS: Readonly<Record<RefKind, string>> = {
  person: 'at-sign',
  group: 'users',
  tag: 'hash',
  list: 'list-checks',
  line: 'check',
  poll: 'vote',
  meet: 'video',
  mail: 'mail',
  event: 'calendar',
  file: 'file',
  contact: 'contact',
};

export type FullKindDef = RefKindDef & RefKindExtras;

const loaded = signal<ReadonlyMap<RefKind, FullKindDef>>(new Map());
const off = signal<ReadonlyMap<RefKind, MessageKey>>(new Map());
const extra = new Map<RefKind, FullKindDef>();
let loading: Promise<ReadonlyMap<RefKind, FullKindDef>> | null = null;

onRefsConfig((changed) => {
  if (changed.has('loadKinds') || changed.has('offKinds') || changed.has('user')) loading = null;
});

function merge(defs: readonly FullKindDef[]): Map<RefKind, FullKindDef> {
  const map = new Map<RefKind, FullKindDef>(extra);
  // The first def of a kind wins; registered ones (people) before sections'.
  for (const def of defs) if (!map.has(def.kind)) map.set(def.kind, def);
  return map;
}

function load(): Promise<ReadonlyMap<RefKind, FullKindDef>> {
  loading ??= (async () => {
    const loader = refsKindLoader();
    const offLoader = refsOffLoader();
    const [defs, offMap] = await Promise.all([
      loader ? loader().catch(() => [] as readonly RefKindDef[]) : Promise.resolve([] as readonly RefKindDef[]),
      offLoader ? offLoader().catch(() => new Map<RefKind, MessageKey>()) : Promise.resolve(new Map<RefKind, MessageKey>()),
    ]);
    const map = merge(defs);
    loaded.value = map;
    off.value = offMap;
    return map;
  })();
  return loading;
}

/** Every kind this person has. Loaded once (sections' refs chunks), then from memory. */
export async function refKinds(): Promise<readonly FullKindDef[]> {
  return [...(await load()).values()];
}

export async function kindDef(kind: RefKind): Promise<FullKindDef | undefined> {
  return (await load()).get(kind);
}

/** The def if it has loaded already (reading it in a component re-renders when it does). Starts the load. */
export function kindDefNow(kind: RefKind): FullKindDef | undefined {
  if (!loading) void load();
  return loaded.value.get(kind);
}

/** Every loaded def, subscribing like kindDefNow. */
export function kindDefsNow(): readonly FullKindDef[] {
  if (!loading) void load();
  return [...loaded.value.values()];
}

/** The title of the section that's off for this person when this kind is theirs ('lists.title'), else null. */
export function kindOffNow(kind: RefKind): MessageKey | null {
  if (!loading) void load();
  return off.value.get(kind) ?? null;
}

/** The def that shows a token's answer: the kind it resolved to ('@mum' may be a contact). */
export function refDefNow(token: RefToken, item?: ResolvedRef | null): FullKindDef | undefined {
  return kindDefNow(item?.kind ?? token.kind);
}

/** The title of the section that is off for this token, from the page's sections or the server's answer; else null. */
export function refOffNow(token: RefToken, item?: ResolvedRef | null): MessageKey | null {
  const section = kindOffNow(item?.kind ?? token.kind);
  if (section) return section;
  return item?.off ? (`${item.off}.title` as MessageKey) : null;
}

/**
 * Add defs that come from outside the sections' manifests (the people kind
 * from the shell, or a test's fake). They win over a section's def of the same kind.
 */
export function registerRefKinds(defs: readonly FullKindDef[]): () => void {
  for (const def of defs) extra.set(def.kind, def);
  loaded.value = new Map([...loaded.value, ...defs.map((def) => [def.kind, def] as const)]);
  return () => {
    for (const def of defs) if (extra.get(def.kind) === def) extra.delete(def.kind);
    loading = null;
    void load();
  };
}

/** The short name a picked option goes into text with: its known name, else its kind's. */
export async function mintName(option: RefOption): Promise<string> {
  if (option.name) return option.name;
  const def = await kindDef(option.kind);
  if (!def) throw new Error(`No reference kind '${option.kind}' here.`);
  return def.name(option);
}

/** Tests: forget the loaded defs. */
export function resetRefKinds(): void {
  extra.clear();
  loading = null;
  loaded.value = new Map();
  off.value = new Map();
}
