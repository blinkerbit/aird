// Which messages of a conversation start open in the reader.
import { describe, expect, it } from 'vitest';
import type { Email } from '../data/types';
import { startOpen } from './Reader';

const mail = (id: string, seen: boolean, boxes: readonly string[]): Email =>
  ({ id, keywords: seen ? { $seen: true } : {}, mailboxIds: Object.fromEntries(boxes.map((box) => [box, true])) });

describe('startOpen', () => {
  it('folds an older read message when the list row was out of date (a reply in the same folder arrived as it was clicked)', () => {
    const first = mail('first', true, ['inbox']);
    const reply = mail('reply', false, ['inbox']);
    expect([...startOpen([first, reply], 'first')]).toEqual(['reply']);
  });

  it('keeps the message asked for open when the newer one is elsewhere (my reply in Sent)', () => {
    const theirs = mail('theirs', true, ['inbox']);
    const mine = mail('mine', true, ['sent']);
    expect(startOpen([theirs, mine], 'theirs')).toEqual(new Set(['mine', 'theirs']));
  });

  it('opens unread messages, drafts and the newest, and the asked-for one when it is the newest', () => {
    const old = mail('old', true, ['inbox']);
    const unread = mail('unread', false, ['inbox']);
    const newest = mail('newest', true, ['inbox']);
    expect(startOpen([old, unread, newest], 'newest')).toEqual(new Set(['newest', 'unread']));
    expect([...startOpen([newest], 'newest')]).toEqual(['newest']);
  });
});
