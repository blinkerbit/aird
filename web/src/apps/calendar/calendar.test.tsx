import { render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import manifest from './manifest';

describe('calendar section', () => {
  it('declares a route that renders', async () => {
    const route = manifest.routes[0];
    expect(route).toBeDefined();
    const { default: Screen } = await route!.load();
    render(<Screen params={{}} query={{}} />);
    expect(screen.getByRole('heading')).toBeTruthy();
  });
});
