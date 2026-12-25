import { beforeEach, describe, expect, it } from 'vitest';
import {
  callHue,
  callInitials,
  clampMiniCallPosition,
  defaultMiniCallPosition,
  fitSend,
  paceBackground,
  roomEncoding,
  sensorPicture,
  stageLayoutFlags,
} from '/static/js/chat-calls.js';

describe('minimized call position helpers', () => {
  it('clamps inside the viewport with a margin', () => {
    expect(clampMiniCallPosition({ left: -40, top: 900 }, 280, 56, 1280, 800, 10))
      .toEqual({ left: 10, top: 734 });
    expect(clampMiniCallPosition({ left: 2000, top: -20 }, 272, 184, 1280, 800, 10))
      .toEqual({ left: 998, top: 10 });
  });

  it('defaults to top-right and shifts left of a dock window', () => {
    const plain = defaultMiniCallPosition(280, 56, 1280, 800, null);
    expect(plain).toEqual({ left: 980, top: 76 });

    const shifted = defaultMiniCallPosition(280, 56, 1280, 800, {
      left: 1000,
      top: 40,
      width: 260,
      height: 420,
    });
    expect(shifted.left).toBeLessThan(plain.left);
    expect(shifted.top).toBe(76);
  });
});

describe('a face without video', () => {
  it('shows up to two initials', () => {
    expect(callInitials('Ana Alvarez')).toBe('AA');
    expect(callInitials('ben')).toBe('B');
    expect(callInitials('mary.jane_watson')).toBe('MW');
    expect(callInitials('ben · screen')).toBe('B');
    expect(callInitials('😀 smile')).toBe('😀S');
    expect(callInitials('')).toBe('');
  });

  it('keeps one hue per name', () => {
    expect(callHue('ben')).toBe(callHue('ben'));
    expect(callHue('ben')).not.toBe(callHue('cleo'));
    expect(callHue('ben')).toBeLessThan(360);
  });
});

describe('call stage layout', () => {
  it('fills one tile and splits many', () => {
    expect(stageLayoutFlags(['camera'], false)).toEqual({
      multi: false,
      screenshare: false,
      pinned: false,
    });
    expect(stageLayoutFlags(['camera', 'camera'], false).multi).toBe(true);
  });

  it('gives a shared screen the main cell ahead of a pin', () => {
    expect(stageLayoutFlags(['screen_share', 'camera'], true)).toEqual({
      multi: true,
      screenshare: true,
      pinned: false,
    });
    expect(stageLayoutFlags(['camera', 'camera'], true).pinned).toBe(true);
  });
});

function cameraTrack(settings, caps) {
  return {
    mediaStreamTrack: {
      kind: 'video',
      getSettings: () => settings,
      getCapabilities: () => caps,
    },
  };
}

const ask1080 = {
  width: 1920,
  height: 1080,
  maxBitrate: 2500000,
  maxFramerate: 30,
  codec: 'h264',
  showHeight: 1080,
};

describe('sensor fit', () => {
  beforeEach(() => {
    localStorage.removeItem('aird.call.picture');
  });

  it('spends a 720 sensor at 30fps', () => {
    const sensor = sensorPicture(cameraTrack(
      { width: 1280, height: 720, frameRate: 30, deviceId: 'cam' },
      { width: { max: 1280 }, height: { max: 720 }, frameRate: { max: 30 } },
    ));
    const fitted = fitSend(ask1080, sensor);
    expect(fitted.width).toBe(1280);
    expect(fitted.height).toBe(720);
    expect(fitted.maxFramerate).toBe(30);
    expect(fitted.maxBitrate).toBe(2488320);
  });

  it('sends a 1080 sensor at 24fps', () => {
    const sensor = sensorPicture(cameraTrack(
      { width: 1920, height: 1080, frameRate: 30 },
      { width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 60 } },
    ));
    const fitted = fitSend(ask1080, sensor);
    expect(fitted.width).toBe(1920);
    expect(fitted.height).toBe(1080);
    expect(fitted.maxFramerate).toBe(24);
    expect(fitted.maxBitrate).toBe(3234816);
  });

  it('still thins 1080p30 when the sensor does not answer', () => {
    const fitted = fitSend(ask1080, null);
    expect(fitted.height).toBe(1080);
    expect(fitted.maxFramerate).toBe(24);
    expect(fitted.maxBitrate).toBe(3234816);
  });

  it('keeps a profile that is already the fitted picture', () => {
    const profile = { width: 1280, height: 720, maxBitrate: 2488320, maxFramerate: 30, codec: 'h264' };
    expect(fitSend(profile, null)).toBe(profile);
  });

  it('keeps a manual preset bitrate when the sensor can cover it', () => {
    localStorage.setItem('aird.call.picture', 'sharp');
    const profile = { width: 1280, height: 720, maxBitrate: 1500000, maxFramerate: 24, codec: 'h264' };
    const sensor = sensorPicture(cameraTrack(
      { width: 1280, height: 720, frameRate: 30 },
      { width: { max: 1280 }, height: { max: 720 }, frameRate: { max: 30 } },
    ));
    expect(fitSend(profile, sensor)).toBe(profile);
  });

  it('scales a tight link instead of spending the full frame', () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', { configurable: true, value: { effectiveType: '3g' } });
    try {
      const profile = {
        width: 1280,
        height: 720,
        maxBitrate: 180000,
        maxFramerate: 12,
        showHeight: 270,
        codec: 'h264',
      };
      const sensor = sensorPicture(cameraTrack(
        { width: 1280, height: 720, frameRate: 30 },
        { width: { max: 1280 }, height: { max: 720 }, frameRate: { max: 30 } },
      ));
      const fitted = fitSend(profile, sensor);
      expect(fitted.maxBitrate).toBe(180000);
      expect(fitted.maxFramerate).toBe(12);
      expect(fitted.scaleDown).toBeCloseTo(720 / 270);
    } finally {
      if (previous) Object.defineProperty(navigator, 'connection', previous);
      else delete navigator.connection;
    }
  });
});

describe('room encoding', () => {
  const profile = {
    width: 1920,
    height: 1080,
    maxBitrate: 3234816,
    maxFramerate: 24,
    codec: 'h264',
  };

  it('keeps a pair on one native layer', () => {
    const next = roomEncoding(profile, 1);
    expect(next.tier).toBe('pair');
    expect(next.profile.scaleDown).toBe(1);
    expect(next.profile.codec).toBe('h264');
  });

  it('caps three or four people at 720 on H.264', () => {
    const next = roomEncoding(profile, 2);
    expect(next.tier).toBe('few');
    expect(next.profile.codec).toBe('h264');
    expect(next.profile.scaleDown).toBeCloseTo(1080 / 720);
    expect(next.profile.showHeight).toBe(720);
    expect(next.profile.maxBitrate).toBe(1500000);
    expect(next.profile.maxFramerate).toBe(24);
  });

  it('uses VP8 layers once five people are in the call', () => {
    const next = roomEncoding(profile, 4);
    expect(next.tier).toBe('group');
    expect(next.profile.codec).toBe('vp8');
    expect(next.profile.showHeight).toBe(720);
    expect(next.profile.maxBitrate).toBe(1500000);
  });
});

describe('sensor picture', () => {
  it('reads the long side of a portrait sensor', () => {
    const upright = sensorPicture(cameraTrack(
      { width: 720, height: 1280, frameRate: 30 },
      { width: { max: 1280 }, height: { max: 1920 } },
    ));
    expect(upright.maxWidth).toBe(1920);
    expect(upright.maxHeight).toBe(1280);
    const swapped = sensorPicture(cameraTrack(
      { width: 1080, height: 1920, frameRate: 30 },
      { width: { max: 1080 }, height: { max: 1920 } },
    ));
    expect(swapped.maxWidth).toBe(1920);
    expect(swapped.maxHeight).toBe(1080);
  });

  it('prefers the camera track over a processed track', () => {
    const picture = sensorPicture({
      _mediaStreamTrack: {
        kind: 'video',
        getSettings: () => ({ width: 1280, height: 720 }),
        getCapabilities: () => ({ width: { max: 1280 }, height: { max: 720 } }),
      },
      mediaStreamTrack: {
        kind: 'video',
        getSettings: () => ({ width: 320, height: 240 }),
        getCapabilities: () => ({ width: { max: 320 }, height: { max: 240 } }),
      },
    });
    expect(picture.maxWidth).toBe(1280);
    expect(picture.maxHeight).toBe(720);
  });
});

describe('background effect pacing', () => {
  function effect(costMs) {
    let clock = 0;
    let slow = 0;
    const done = [];
    const dropped = [];
    const fx = {
      transformer: {
        transform(frame) {
          clock += costMs;
          done.push(frame.id);
          return Promise.resolve();
        },
      },
    };
    paceBackground(fx, () => { slow += 1; }, () => clock);
    const play = (seconds, fps = 24) => {
      for (let i = 0; i < seconds * fps; i += 1) {
        clock = Math.max(clock, (i * 1000) / fps);
        fx.transformer.transform({ id: i, close: () => dropped.push(i) }, {});
      }
    };
    return { play, done, dropped, slow: () => slow };
  }

  it('leaves a fast computer alone', () => {
    const fx = effect(8);
    fx.play(4);
    expect(fx.dropped).toEqual([]);
    expect(fx.slow()).toBe(0);
  });

  it('closes the frames it skips and leaves the page most of the time', () => {
    const fx = effect(40);
    fx.play(4);
    expect(fx.done.length + fx.dropped.length).toBe(96);
    expect(fx.done.length * 40).toBeLessThanOrEqual(4000 * 0.45);
    expect(fx.slow()).toBe(0);
  });

  it('gives up on a computer that is far too slow', () => {
    const fx = effect(300);
    fx.play(15);
    expect(fx.slow()).toBe(1);
    expect(fx.done.length).toBeLessThan(12);
  });

  it('gives up on the first frames when they take seconds', () => {
    const fx = effect(2000);
    fx.play(15);
    expect(fx.slow()).toBe(1);
    expect(fx.done.length).toBe(2);
  });
});
