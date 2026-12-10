// The shared tag field: what it saves, and what it refuses to clear.
import { renderHook, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { useUserTags } from '@shell/parts/tags';

let server: FakeJmap;

beforeEach(() => {
  server = new FakeJmap();
  startTestEngine({ server });
});

afterEach(() => {
  stopEngine();
});

describe('useUserTags', () => {
  it('starts with the tags the item has, and saves new ones before their ids', async () => {
    server.route('GET', '/api/user-tags', () => ({ tags: [{ id: 4, name: 'Clients' }, { id: 5, name: 'Family' }] }));
    const made: unknown[] = [];
    server.route('POST', '/api/user-tags', ({ body }) => {
      made.push(body);
      return { id: 9, name: 'Board' };
    });
    const { result } = renderHook(() => useUserTags([5]));
    await waitFor(() => expect(result.current.value.map((hit) => hit.title)).toEqual(['Family']));
    expect(result.current.send).toBe(true);
    expect(result.current.freeEntry('family')).toBeNull(); // exists already
    expect(result.current.freeEntry('x'.repeat(65))).toBeNull(); // too long

    const board = result.current.freeEntry('Board');
    expect(board?.title).toBe('Board');
    result.current.change([...result.current.value, board!]);
    await waitFor(() => expect(result.current.value).toHaveLength(2));
    expect(await result.current.ids()).toEqual([5, 9]);
    expect(made).toEqual([{ name: 'Board', access: 'none' }]);
  });

  it('never clears an item\'s tags when they could not be read and nothing changed', async () => {
    server.route('GET', '/api/user-tags', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- FakeJmap's way to answer with an error
      throw new Response('{"error":"internal"}', { status: 500, headers: { 'Content-Type': 'application/json' } });
    });
    const { result } = renderHook(() => useUserTags([4]));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.send).toBe(false);
    expect(result.current.value).toEqual([]);
    // A new tag can still be typed, and then the choice is the person's.
    result.current.change([result.current.freeEntry('Board')!]);
    await waitFor(() => expect(result.current.send).toBe(true));
  });
});
