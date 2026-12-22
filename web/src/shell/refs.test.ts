// The shell's part of references: the sections' RefKindDefs, loaded only for
// sections the person may use, and the kinds whose section is off for them.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RefKindDef } from '@contracts/refs';
import type { SectionManifest } from '@contracts/section';

const usable = vi.hoisted(() => new Set<string>());
vi.mock('./state', () => ({
  sections: { value: [] },
  usableSection: (id: string) => Promise.resolve(usable.has(id) ? ({ id } as SectionManifest) : undefined),
}));

const { loadRefKinds, offRefKinds } = await import('./refs');

function section(id: string, refs?: () => Promise<readonly RefKindDef[]>): SectionManifest {
  return { id, title: `${id}.title`, icon: 'list', plugin: null, routes: [], ...(refs ? { refs } : {}) } as unknown as SectionManifest;
}

const def = (kind: RefKindDef['kind']) => ({ kind }) as RefKindDef;

afterEach(() => usable.clear());

describe('shell refs', () => {
  it('loads the kinds of usable sections only, and skips one that fails', async () => {
    const lists = vi.fn(() => Promise.resolve([def('list'), def('line')]));
    const polls = vi.fn(() => Promise.resolve([def('poll')]));
    const broken = vi.fn(() => Promise.reject(new Error('chunk failed')));
    usable.add('lists');
    usable.add('broken');
    const kinds = await loadRefKinds([section('lists', lists), section('polls', polls), section('broken', broken), section('plain')]);
    expect(kinds.map((kind) => kind.kind)).toEqual(['list', 'line']);
    expect(polls).not.toHaveBeenCalled();
    expect(broken).toHaveBeenCalled();
  });

  it("names the section that's off for each of its kinds", async () => {
    usable.add('lists');
    const off = await offRefKinds([section('lists'), section('polls'), section('meet')]);
    expect(off.get('poll')).toBe('polls.title');
    expect(off.get('meet')).toBe('meet.title');
    expect(off.has('list')).toBe(false);
    expect(off.has('person')).toBe(false);
    // Sections this page doesn't have at all are not "off".
    expect(off.has('mail')).toBe(false);
  });
});
