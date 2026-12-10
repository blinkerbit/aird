// "3 of 120" in the reader's toolbar.
import { describe, expect, it } from 'vitest';
import { positionIn } from './nav';

describe('position in the list', () => {
  const listed = ['a\n1', 'a\n2', 'a\n3'];

  it('counts from one, out of the server’s total', () => {
    expect(positionIn(listed, 'a\n2', 120)).toEqual({ at: 2, of: 120 });
  });

  it('uses what is loaded when the total is unknown or smaller', () => {
    expect(positionIn(listed, 'a\n3', null)).toEqual({ at: 3, of: 3 });
    expect(positionIn(listed, 'a\n1', 1)).toEqual({ at: 1, of: 3 });
  });

  it('says nothing for a message that isn’t listed', () => {
    expect(positionIn(listed, 'a\n9', 120)).toBeNull();
  });
});
