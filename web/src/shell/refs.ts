// References for the whole app: hands lib/refs the engine's HTTP client, who
// is signed in, and the loader for the sections' RefKindDefs (each manifest's
// lazy `refs`, for sections the person may use). Started once by main.tsx.
import type { RefKind, RefKindDef } from '@contracts/refs';
import type { SectionManifest } from '@contracts/section';
import type { MessageKey } from '@contracts/ui';
import type { Http } from '@engine';
import { configureRefs } from '@lib/refs/config';
import { KIND_SECTION } from '@lib/refs/registry';
import { registerPeopleRefs } from './person-refs';

// The peek and viewer slot loads with the rest (main.tsx mounts it once this chunk is in).
export { RefHostSlot } from './refs-host';
import { sections, usableSection } from './state';

/** Every RefKindDef of the sections this person may use (once /api/me has said which). */
export async function loadRefKinds(list: readonly SectionManifest[] = sections.value): Promise<readonly RefKindDef[]> {
  const usable = await Promise.all(list.map(async (section) => ((await usableSection(section.id)) ? section : undefined)));
  const found = await Promise.all(
    usable.flatMap((section) => (section?.refs ? [section.refs().catch((): readonly RefKindDef[] => [])] : [])),
  );
  return found.flat();
}

/** Kinds whose section is turned off for this person, with the section's title ("Lists is turned off for you"). */
export async function offRefKinds(list: readonly SectionManifest[] = sections.value): Promise<ReadonlyMap<RefKind, MessageKey>> {
  const byId = new Map(list.map((section) => [section.id, section]));
  const off = new Map<RefKind, MessageKey>();
  for (const [kind, id] of Object.entries(KIND_SECTION) as [RefKind, string | null][]) {
    const section = id ? byId.get(id) : undefined;
    if (section && !(await usableSection(section.id))) off.set(kind, section.title);
  }
  return off;
}

/** Call once /api/me is being loaded (usableSection waits for it). */
export function startRefs(http: Http, user: string | null): void {
  configureRefs({ http, user, loadKinds: () => loadRefKinds(), offKinds: () => offRefKinds() });
  // People, contacts and groups belong to no one section (shell/person-refs).
  registerPeopleRefs();
}
