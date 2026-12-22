// The kinds: loaded once from the sections, registered ones winning, and the
// off sections; mintName uses a known name before asking the kind.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RefKindDef } from '@contracts/refs';
import { configureRefs } from './config';
import { kindDef, kindOffNow, mintName, refKinds, refOffNow, registerRefKinds, resetRefKinds, type FullKindDef } from './registry';

function def(kind: RefKindDef['kind'], label = 'core.refs.kind.list'): FullKindDef {
  return { kind, icon: 'list', label, search: () => Promise.resolve([]), name: (option) => Promise.resolve(`${option.id}-minted`), peek: () => Promise.reject(new Error('x')), href: () => '/' } as FullKindDef;
}

afterEach(() => {
  configureRefs({ loadKinds: null, offKinds: null });
  resetRefKinds();
});

describe('registry', () => {
  it('loads the sections’ kinds once', async () => {
    const loadKinds = vi.fn(() => Promise.resolve([def('list'), def('poll')]));
    configureRefs({ loadKinds });
    expect((await refKinds()).map((found) => found.kind)).toEqual(['list', 'poll']);
    await kindDef('poll');
    expect(loadKinds).toHaveBeenCalledTimes(1);
  });

  it('a registered kind wins over a section’s', async () => {
    const mine = def('person', 'core.refs.kind.person');
    configureRefs({ loadKinds: () => Promise.resolve([def('person')]) });
    const off = registerRefKinds([mine]);
    expect(await kindDef('person')).toBe(mine);
    off();
    expect(await kindDef('person')).not.toBe(mine);
  });

  it('knows which sections are off, from the page or the answer', async () => {
    configureRefs({ offKinds: () => Promise.resolve(new Map([['poll', 'polls.title']])) });
    await refKinds();
    expect(kindOffNow('poll')).toBe('polls.title');
    expect(refOffNow({ kind: 'list', name: 'x' }, { kind: 'list', name: 'x', state: 'hidden', canOpen: false, title: '', off: 'lists' })).toBe('lists.title');
    expect(refOffNow({ kind: 'list', name: 'x' }, null)).toBeNull();
  });

  it('mintName uses the option’s name, else asks its kind', async () => {
    registerRefKinds([def('mail')]);
    expect(await mintName({ kind: 'mail', id: 'M1', title: 'x', name: 'known' })).toBe('known');
    expect(await mintName({ kind: 'mail', id: 'M1', title: 'x' })).toBe('M1-minted');
    await expect(mintName({ kind: 'file', id: 'F1', title: 'x' })).rejects.toThrow();
  });
});
