import { describe, expect, it } from 'vitest';
import manifest from './manifest';

describe('gitlab section', () => {
  it('serves /gitlab under the gitlab plugin, with no nav item', async () => {
    expect(manifest).toMatchObject({ id: 'gitlab', title: 'gitlab.title', plugin: 'gitlab' });
    expect(manifest.nav).toBeUndefined();
    expect(manifest.routes.map((route) => route.path)).toEqual(['/gitlab']);
    const screen = await manifest.routes[0]!.load();
    expect(typeof screen.default).toBe('function');
  });
});
