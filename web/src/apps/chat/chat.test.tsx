import { render, screen } from '@testing-library/preact';
import type { ComponentType } from 'preact';
import { describe, expect, it } from 'vitest';
import type { RouteProps } from '@contracts/section';
import { activeId } from './data/store';
import manifest from './manifest';

describe('chat section', () => {
  it('declares a route that renders', async () => {
    const route = manifest.routes[0];
    expect(route).toBeDefined();
    const { default: Screen } = await route!.load();
    render(<Screen params={{}} query={{}} />);
    expect(screen.getByRole('heading')).toBeTruthy();
  });

  it('does not publish or clear the open conversation from a background tile', async () => {
    activeId.value = 'kept';
    const route = manifest.routes[0];
    const { default: Screen } = await route!.load();
    const Held = Screen as ComponentType<RouteProps & { live?: boolean }>;
    const view = render(<Held params={{}} query={{ c: 'other' }} live={false} />);
    expect(activeId.value).toBe('kept');
    view.unmount();
    expect(activeId.value).toBe('kept');
    activeId.value = '';
  });

  it('clears the open conversation when its tile loses focus or closes, but not one another chat tile set', async () => {
    activeId.value = '';
    const route = manifest.routes[0];
    const { default: Screen } = await route!.load();
    const Held = Screen as ComponentType<RouteProps & { live?: boolean }>;
    const both = (aLive: boolean, bLive: boolean, showA = true) => (
      <>
        {showA ? <Held key="a" params={{}} query={{ c: 'one' }} live={aLive} /> : null}
        <Held key="b" params={{}} query={{ c: 'two' }} live={bLive} />
      </>
    );
    const view = render(both(true, false));
    expect(activeId.value).toBe('one');
    // Focus moves to the other chat tile, whichever order the tiles update in.
    view.rerender(both(false, true));
    expect(activeId.value).toBe('two');
    view.rerender(both(true, false));
    expect(activeId.value).toBe('one');
    // Focus leaves chat for another section: nothing is open in chat any more.
    view.rerender(both(false, false));
    expect(activeId.value).toBe('');
    view.rerender(both(false, true));
    expect(activeId.value).toBe('two');
    // The background tile closes: the focused one keeps its conversation.
    view.rerender(both(false, true, false));
    expect(activeId.value).toBe('two');
    view.rerender(<p>Elsewhere</p>);
    expect(activeId.value).toBe('');
  });
});
