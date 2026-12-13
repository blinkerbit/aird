import { describe, expect, it } from 'vitest';
import { gifDurationMs, gifFrameAt, gifRunMs } from './gif-run';

function gif(delayCs: number): Uint8Array {
  return new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x21, 0xf9, 0x04, 0x00, delayCs & 0xff, (delayCs >> 8) & 0xff, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00, 0x3b,
  ]);
}

describe('gifDurationMs', () => {
  it('reads a frame delay and ignores anything that is not a GIF', () => {
    expect(gifDurationMs(gif(50))).toBe(500);
    expect(gifDurationMs(gif(0))).toBe(100);
    expect(gifDurationMs(new Uint8Array([1, 2, 3]))).toBe(0);
  });

  it('finds the frame on screen, loop after loop', () => {
    const delays = [300, 100, 600];
    expect([0, 299, 300, 399, 400, 999, 1000, 2350].map((ms) => gifFrameAt(delays, ms))).toEqual([0, 0, 1, 1, 2, 2, 0, 1]);
    expect(gifFrameAt([], 50)).toBe(0);
  });

  it('plays for three loops', () => {
    expect(gifRunMs(500)).toBe(1500);
    expect(gifRunMs(0)).toBe(8400);
  });
});
