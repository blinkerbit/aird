// Inline pictures: which load, and which the body showed (so they aren't
// offered again as attachments).
import { describe, expect, it } from 'vitest';
import type { InlinePart } from '../data/bodies';
import { inlinePlan, shownInline } from './MessageBody';

const picture = (blobId: string, fields: Partial<InlinePart> = {}): InlinePart => ({ blobId, type: 'image/png', size: 1000, cid: `${blobId}@x`, name: null, ...fields });

describe('inline pictures', () => {
  it('loads pictures only, each under the cap and all under the total cap', () => {
    const large = (blobId: string) => picture(blobId, { size: 4_900_000 });
    const parts = [picture('a'), picture('svg', { type: 'image/svg+xml' }), picture('big', { size: 6_000_000 }), large('b'), large('c'), large('d'), large('e'), large('over'), picture('f')];
    // 'over' would take the total past 20 MB; the small one after it still fits.
    expect(inlinePlan(parts)).toEqual([0, 3, 4, 5, 6, 8]);
  });

  it('counts a picture as shown when the body uses it and it loaded', () => {
    const parts = [picture('a'), picture('b'), picture('c')];
    const loaded = new Map([['cid:a@x', 'blob:1'], ['cid:aird-inline-1', 'blob:2']]);
    expect([...shownInline(parts, ['cid:a@x', 'cid:aird-inline-1', 'cid:c@x'], loaded)]).toEqual(['a', 'b']);
  });

  it('while loading, counts the pictures that will load', () => {
    const parts = [picture('a'), picture('svg', { type: 'image/svg+xml' })];
    expect([...shownInline(parts, ['cid:a@x', 'cid:svg@x'], null)]).toEqual(['a']);
  });

  it('counts nothing the body doesn’t use', () => {
    expect(shownInline([picture('a')], [], null).size).toBe(0);
  });
});
