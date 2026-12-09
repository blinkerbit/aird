import { describe, expect, it } from 'vitest';
import { klipyMediaUrl, klipyPage } from '/static/js/klipy-url.js';

describe('klipy urls', () => {
  it('keeps klipy media hosts', () => {
    expect(klipyMediaUrl('https://static.klipy.com/ii/abc/clip.gif')).toBe(
      'https://static.klipy.com/ii/abc/clip.gif',
    );
    expect(klipyMediaUrl('https://static2.klipy.com/ii/abc/clip.gif')).toContain('static2.klipy.com');
    expect(klipyMediaUrl('http://static.klipy.com/a.gif')).toBe('');
    expect(klipyMediaUrl('https://evil.example/a.gif')).toBe('');
    expect(klipyMediaUrl('https://user:pass@static.klipy.com/a.gif')).toBe('');
  });

  it('falls back to the klipy page', () => {
    expect(klipyPage('https://klipy.com/gifs/hello-hi-662', 'hello-hi-662')).toBe(
      'https://klipy.com/gifs/hello-hi-662',
    );
    expect(klipyPage('https://evil.example/x', 'hello-hi-662')).toBe(
      'https://klipy.com/gifs/hello-hi-662',
    );
  });
});
