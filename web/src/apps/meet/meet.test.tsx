import { render, screen } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import manifest from './manifest';
import { FakeServer } from './test-server';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));

beforeEach(() => {
  const server = new FakeServer();
  server.route('GET', '/api/meet', () => ({ meets: [] }));
  engine.http = server.http;
});

describe('meet section', () => {
  it('declares the hub and the join link, under the meet plugin', () => {
    expect(manifest).toMatchObject({ id: 'meet', icon: 'video', plugin: 'meet', nav: { order: 70, path: '/meet' } });
    expect(manifest.routes.map((route) => route.path)).toEqual(['/meet', '/meet/:slug']);
  });

  it('declares routes that render', async () => {
    for (const route of manifest.routes) {
      const { default: Screen } = await route.load();
      const view = render(<Screen params={{ slug: 'x' }} query={{}} />);
      expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
      view.unmount();
    }
  });
});
