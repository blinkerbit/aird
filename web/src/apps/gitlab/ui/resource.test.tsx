// The page's loader: a local change (our own write, a pushed event) made while
// a read is on its way shows at once, and that read is asked again rather than
// dropped, so what it would have brought (a resync after the socket was down)
// still arrives.
import { act, render, screen, waitFor } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetAll, useResource, type Resource } from './resource';

let answers: ((value: readonly string[]) => void)[] = [];
let resource: Resource<readonly string[]> | null = null;
const load = vi.fn(
  () =>
    new Promise<readonly string[]>((resolve) => {
      answers.push(resolve);
    }),
);

function Harness() {
  const shown = useResource<readonly string[]>('list|a', load);
  resource = shown;
  return <p data-testid="shown">{shown.data?.join(',') ?? 'nothing'}</p>;
}

function current(): Resource<readonly string[]> {
  if (!resource) throw new Error('not rendered');
  return resource;
}

const shown = () => screen.getByTestId('shown').textContent;

beforeEach(() => {
  forgetAll();
  answers = [];
  resource = null;
  load.mockClear();
});

describe('useResource', () => {
  it('asks again for a read that a local change overtook, and its caller gets that answer', async () => {
    render(<Harness />);
    act(() => answers[0]?.(['a']));
    await waitFor(() => expect(shown()).toBe('a'));

    let reloading: Promise<boolean> = Promise.resolve(false);
    act(() => {
      reloading = current().reload();
    });
    expect(load).toHaveBeenCalledTimes(2);
    act(() => current().update((list) => [...list, 'mine']));
    expect(shown()).toBe('a,mine');
    expect(load).toHaveBeenCalledTimes(3);

    // The overtaken answer arrives late: it changes nothing.
    act(() => answers[1]?.(['a']));
    act(() => answers[2]?.(['a', 'mine', 'missed']));
    await expect(reloading).resolves.toBe(true);
    await waitFor(() => expect(shown()).toBe('a,mine,missed'));
  });

  it('reads again when a change comes before anything is shown', async () => {
    render(<Harness />);
    act(() => current().update((list) => [...list, 'early']));
    expect(load).toHaveBeenCalledTimes(2);
    act(() => answers[1]?.(['a', 'early']));
    await waitFor(() => expect(shown()).toBe('a,early'));
  });

  it("doesn't read again for a change when nothing is on its way", async () => {
    render(<Harness />);
    act(() => answers[0]?.(['a']));
    await waitFor(() => expect(shown()).toBe('a'));
    act(() => current().update((list) => [...list, 'b']));
    act(() => current().set(['c']));
    expect(shown()).toBe('c');
    expect(load).toHaveBeenCalledTimes(1);
  });
});
