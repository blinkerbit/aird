// What each conversation's composer is holding: staged files stay with their own chat.
import { describe, expect, it } from 'vitest';
import { composerFor, MAX_ATTACHMENTS, stageFiles } from './composer-state';

const file = (name: string): File => new File(['x'], name, { type: 'text/plain', lastModified: 1 });

describe('composer state', () => {
  it('keeps staged files with their own chat when another chat opens, skips duplicates, and stops at 10', () => {
    stageFiles('chat-a', [file('a.txt'), file('b.txt'), file('a.txt')]);
    expect(composerFor('chat-a').files.value.map((f) => f.name)).toEqual(['a.txt', 'b.txt']);
    expect(composerFor('chat-b').files.value).toEqual([]);
    stageFiles('chat-b', Array.from({ length: 12 }, (_unused, i) => file(`f${i}.txt`)));
    expect(composerFor('chat-b').files.value).toHaveLength(MAX_ATTACHMENTS);
    expect(composerFor('chat-a').files.value).toHaveLength(2);
  });
});
