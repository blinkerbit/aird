import { afterEach, describe, expect, it } from 'vitest';
import type { EmojiGroup } from '@lib/legacy/chat/emoji-data';
import { writeRaw } from '@lib/storage';
import { emojiIndex, entriesFor, RECENT_KEY, RECENT_MAX, recentEmoji, rememberEmoji, searchEmoji, toneLabel } from './emoji';
import { errorText } from './errors';
import { ABOVE, gridMove, isTypingKey } from './grid-nav';
import { klipyMediaUrl } from './klipy';
import {
  barLevels,
  formatVoiceClock,
  pickVoiceMime,
  playableVoiceType,
  resampleLevels,
  voiceExtForMime,
  voiceFileName,
  wasStopped,
} from './voice';

describe('gridMove', () => {
  it('moves by one sideways and by a row up and down', () => {
    expect(gridMove('ArrowRight', 0, 10, 4)).toBe(1);
    expect(gridMove('ArrowRight', 9, 10, 4)).toBe(9);
    expect(gridMove('ArrowLeft', 0, 10, 4)).toBe(0);
    expect(gridMove('ArrowDown', 1, 10, 4)).toBe(5);
    expect(gridMove('ArrowUp', 5, 10, 4)).toBe(1);
  });

  it('leaves upwards from the first row and lands on the last item from a row above a short one', () => {
    expect(gridMove('ArrowUp', 2, 10, 4)).toBe(ABOVE);
    expect(gridMove('ArrowDown', 7, 10, 4)).toBe(9);
    expect(gridMove('ArrowDown', 9, 10, 4)).toBe(9);
  });

  it('goes to row ends, list ends and a page away', () => {
    expect(gridMove('Home', 6, 10, 4)).toBe(4);
    expect(gridMove('End', 4, 10, 4)).toBe(7);
    expect(gridMove('End', 8, 10, 4)).toBe(9);
    expect(gridMove('Home', 6, 10, 4, true)).toBe(0);
    expect(gridMove('End', 1, 10, 4, true)).toBe(9);
    expect(gridMove('PageDown', 0, 40, 2)).toBe(8);
    expect(gridMove('PageUp', 3, 40, 2)).toBe(0);
    expect(gridMove('End', 1, 5, 1)).toBe(4);
    expect(gridMove('Home', 3, 5, 1)).toBe(0);
  });

  it('ignores other keys and empty grids', () => {
    expect(gridMove('a', 0, 10, 4)).toBeNull();
    expect(gridMove('ArrowDown', 0, 0, 4)).toBeNull();
  });

  it('knows typing keys', () => {
    expect(isTypingKey({ key: 'a', ctrlKey: false, metaKey: false, altKey: false })).toBe(true);
    expect(isTypingKey({ key: 'a', ctrlKey: true, metaKey: false, altKey: false })).toBe(false);
    expect(isTypingKey({ key: ' ', ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
    expect(isTypingKey({ key: 'Enter', ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
  });
});

describe('klipyMediaUrl', () => {
  it('keeps https images on KLIPY static hosts only', () => {
    expect(klipyMediaUrl('https://static.klipy.com/a.gif')).toBe('https://static.klipy.com/a.gif');
    expect(klipyMediaUrl('https://static2.KLIPY.com/a.gif')).toBe('https://static2.klipy.com/a.gif');
    const plain = new URL('https://static.klipy.com/a.gif');
    plain.protocol = 'http:';
    expect(klipyMediaUrl(plain.href)).toBe('');
    expect(klipyMediaUrl('https://evil.com/static.klipy.com/a.gif')).toBe('');
    expect(klipyMediaUrl('https://user:pw@static.klipy.com/a.gif')).toBe('');
    expect(klipyMediaUrl('https://static.klipy.com.evil.com/a.gif')).toBe('');
    expect(klipyMediaUrl('not a url')).toBe('');
    expect(klipyMediaUrl(undefined)).toBe('');
  });
});

describe('voice rules', () => {
  it('prefers webm/opus, then webm, mp4 and ogg', () => {
    expect(pickVoiceMime({ isTypeSupported: () => true })).toBe('audio/webm;codecs=opus');
    expect(pickVoiceMime({ isTypeSupported: (type) => type === 'audio/mp4' })).toBe('audio/mp4');
    expect(pickVoiceMime({ isTypeSupported: () => false })).toBe('');
    expect(pickVoiceMime({})).toBe('');
  });

  it('names files voice_<timestamp>.<ext> by format', () => {
    expect(voiceExtForMime('audio/mp4')).toBe('m4a');
    expect(voiceExtForMime('audio/ogg;codecs=opus')).toBe('ogg');
    expect(voiceExtForMime('audio/mpeg')).toBe('mp3');
    expect(voiceExtForMime('audio/webm;codecs=opus')).toBe('webm');
    expect(voiceFileName('audio/mp4', 1700000000000)).toBe('voice_1700000000000.m4a');
  });

  it('plays back with the plain audio type', () => {
    expect(playableVoiceType('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(playableVoiceType('')).toBe('audio/webm');
    expect(playableVoiceType('video/webm')).toBe('audio/webm');
  });

  it('formats the clock as m:ss', () => {
    expect(formatVoiceClock(0)).toBe('0:00');
    expect(formatVoiceClock(65.9)).toBe('1:05');
    expect(formatVoiceClock(Number.NaN)).toBe('0:00');
  });

  it('turns samples into bar levels', () => {
    const silence = new Uint8Array(16).fill(128);
    expect(barLevels(silence, 4)).toEqual([0, 0, 0, 0]);
    const loud = new Uint8Array(16).fill(128);
    loud[0] = 255;
    expect(barLevels(loud, 4)[0]).toBe(1);
    expect(resampleLevels([], 3)).toEqual([0.28, 0.28, 0.28]);
    expect(resampleLevels([0.1, 0.9, 0.2, 0.4], 2)).toEqual([0.9, 0.4]);
  });

  it('recognises a stopped upload', () => {
    expect(wasStopped(new DOMException('x', 'AbortError'))).toBe(true);
    expect(wasStopped({ code: 'aborted' })).toBe(true);
    expect(wasStopped({ stopped: true })).toBe(true);
    expect(wasStopped(new Error('network'))).toBe(false);
    expect(wasStopped(null)).toBe(false);
  });
});

describe('errorText', () => {
  it("uses the server's words only when the server answered", () => {
    expect(errorText(Object.assign(new Error('KLIPY is not configured'), { status: 503 }), 'fallback')).toBe('KLIPY is not configured');
    expect(errorText(new Error('offline'), 'fallback')).toBe('fallback');
  });
});

describe('emoji data', () => {
  const groups: EmojiGroup[] = [
    { name: 'Smileys & Emotion', items: [{ emoji: '😀', name: 'grinning face', tones: [] }] },
    { name: 'People & Body', items: [{ emoji: '👋', name: 'waving hand', tones: ['👋🏻', '👋🏼', '👋🏽', '👋🏾', '👋🏿'] }] },
  ];

  afterEach(() => {
    writeRaw(RECENT_KEY, null);
  });

  it('keeps recents newest first, without repeats, at most 32 (the old storage key)', () => {
    expect(recentEmoji()).toEqual([]);
    rememberEmoji('😀');
    rememberEmoji('👋');
    expect(rememberEmoji('😀')).toEqual(['😀', '👋']);
    for (let i = 0; i < 40; i += 1) rememberEmoji(String.fromCodePoint(0x1f600 + i));
    expect(recentEmoji()).toHaveLength(RECENT_MAX);
  });

  it('ignores broken stored recents', () => {
    writeRaw(RECENT_KEY, '{not json');
    expect(recentEmoji()).toEqual([]);
    writeRaw(RECENT_KEY, JSON.stringify(['😀', 3, '', null]));
    expect(recentEmoji()).toEqual(['😀']);
  });

  it('searches names word by word, or by the emoji itself', () => {
    expect(searchEmoji(groups, 'face grin').map((e) => e.emoji)).toEqual(['😀']);
    expect(searchEmoji(groups, '👋').map((e) => e.emoji)).toEqual(['👋']);
    expect(searchEmoji(groups, '  ')).toEqual([]);
    expect(searchEmoji(groups, 'a', 1)).toHaveLength(1);
  });

  it('names skin-tone variants after their base', () => {
    const index = emojiIndex(groups);
    expect(entriesFor(['👋🏽', '🦄'], index)).toEqual([
      { emoji: '👋🏽', name: 'waving hand', tones: [] },
      { emoji: '🦄', name: '🦄', tones: [] },
    ]);
    expect(toneLabel('waving hand', 2)).toBe('waving hand, medium skin tone');
    expect(toneLabel('waving hand', -1)).toBe('waving hand, default skin tone');
  });
});
