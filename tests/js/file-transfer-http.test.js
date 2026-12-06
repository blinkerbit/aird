import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadClassicScript } from './helpers.js';

describe('AirdFileTransferHttp', () => {
  beforeEach(() => {
    delete globalThis.AirdFileTransferHttp;
    delete globalThis.AirdTransferBackground;
    delete globalThis.AirdRuntimeConfig;
    globalThis.__BROWSE_CONFIG = {};
    loadClassicScript('aird/static/js/transfer-engine/scheduler.js');
    loadClassicScript('aird/static/js/transfer-background.js');
    loadClassicScript('aird/static/js/file-transfer-http.js');
  });

  it('exposes default thresholds', () => {
    const FTH = globalThis.AirdFileTransferHttp;
    expect(FTH.largeThreshold()).toBe(32 * 1024 * 1024);
    expect(FTH.rangeChunkBytes()).toBe(90 * 1024 * 1024);
    expect(FTH.rangeUploadConcurrency()).toBe(16);
  });

  it('clamps concurrency from config', () => {
    globalThis.__BROWSE_CONFIG = { rangeUploadConcurrency: 100 };
    expect(globalThis.AirdFileTransferHttp.rangeUploadConcurrency()).toBe(64);
    globalThis.__BROWSE_CONFIG = { rangeUploadConcurrency: 0 };
    expect(globalThis.AirdFileTransferHttp.rangeUploadConcurrency()).toBe(16);
  });

  it('createCancelScope abort cancels tracked XHRs', () => {
    const scope = globalThis.AirdFileTransferHttp.createCancelScope();
    const xhr = {
      abort: vi.fn(),
      addEventListener: vi.fn(),
    };
    scope.trackXhr(xhr);
    scope.abort();
    expect(scope.aborted).toBe(true);
    expect(xhr.abort).toHaveBeenCalled();
  });

  it('pauseInFlight soft-aborts without marking cancelled', async () => {
    const scope = globalThis.AirdFileTransferHttp.createCancelScope();
    const xhr = {
      abort: vi.fn(),
      addEventListener: vi.fn(),
    };
    scope.trackXhr(xhr);
    scope.pauseInFlight();
    expect(scope.aborted).toBe(false);
    expect(xhr.abort).toHaveBeenCalled();
    expect(scope.softAborting).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(scope.softAborting).toBe(false);
  });

  it('small upload syncs background state before sending', async () => {
    const BG = globalThis.AirdTransferBackground;
    const sync = vi.spyOn(BG, 'syncFromDocument');
    const open = vi.fn();
    const send = vi.fn();
    const setRequestHeader = vi.fn();

    class FakeXHR {
      constructor() {
        this.upload = { addEventListener: vi.fn() };
        this._listeners = {};
      }
      addEventListener(type, fn) {
        (this._listeners[type] ||= []).push(fn);
      }
      open(...args) { open(...args); }
      setRequestHeader(...args) { setRequestHeader(...args); }
      send(body) {
        send(body);
        queueMicrotask(() => {
          this.status = 200;
          this.responseText = 'Upload successful';
          for (const fn of this._listeners.load || []) fn();
        });
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXHR);

    const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
    const result = await globalThis.AirdFileTransferHttp.uploadFile(file, {
      uploadDir: '',
      filename: 'hello.txt',
    });

    expect(sync).toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith('POST', '/upload');
    expect(send).toHaveBeenCalled();
    expect(setRequestHeader).toHaveBeenCalledWith('X-Upload-Filename', 'hello.txt');
    expect(result.message).toMatch(/successful/i);
  });

  it('percent-encodes non-ASCII upload names so the header can carry them', async () => {
    const setRequestHeader = vi.fn();

    class FakeXHR {
      constructor() {
        this.upload = { addEventListener: vi.fn() };
        this._listeners = {};
      }
      addEventListener(type, fn) {
        (this._listeners[type] ||= []).push(fn);
      }
      open() {}
      setRequestHeader(...args) { setRequestHeader(...args); }
      send() {
        queueMicrotask(() => {
          this.status = 200;
          this.responseText = 'Upload successful';
          for (const fn of this._listeners.load || []) fn();
        });
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXHR);

    await globalThis.AirdFileTransferHttp.uploadFile(
      new File(['pdf'], '城市地理学.pdf'),
      { uploadDir: '文档', filename: '城市地理学.pdf' }
    );

    expect(setRequestHeader).toHaveBeenCalledWith(
      'X-Upload-Dir',
      encodeURIComponent('文档')
    );
    expect(setRequestHeader).toHaveBeenCalledWith(
      'X-Upload-Filename',
      encodeURIComponent('城市地理学.pdf')
    );
  });

  it('WireGuard small files still use one direct POST', async () => {
    const open = vi.fn();

    class FakeXHR {
      constructor() {
        this.upload = { addEventListener: vi.fn() };
        this._listeners = {};
      }
      addEventListener(type, fn) {
        (this._listeners[type] ||= []).push(fn);
      }
      open(...args) { open(...args); }
      setRequestHeader() {}
      send() {
        queueMicrotask(() => {
          this.status = 200;
          this.responseText = 'Upload successful';
          for (const fn of this._listeners.load || []) fn();
        });
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXHR);

    await globalThis.AirdFileTransferHttp.uploadFile(
      new File(['large-enough'], 'large.bin'),
      {
        strategy: {
          profile: 'wireguard',
          uploadTransport: 'stream',
          directUploadMaxBytes: 1,
        },
      }
    );

    expect(open).toHaveBeenCalledWith('POST', '/upload');
  });

  it('WireGuard large files use parallel HTTP ranges', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('/api/upload/range/session')) {
        return {
          ok: true,
          json: async () => ({ upload_id: 'u1', chunk_bytes: 32 * 1024 * 1024 }),
          text: async () => '',
        };
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const open = vi.fn();
    class FakeXHR {
      constructor() {
        this.upload = { addEventListener: vi.fn() };
        this._listeners = {};
        this.abort = function () {};
      }
      addEventListener(type, fn) {
        (this._listeners[type] ||= []).push(fn);
      }
      open(...args) { open(...args); }
      setRequestHeader() {}
      send() {
        this.status = 201;
        this.responseText = '';
        queueMicrotask(() => {
          for (const fn of this._listeners.load || []) fn();
        });
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXHR);

    const file = {
      name: 'big.bin',
      size: 32 * 1024 * 1024,
      slice() { return new Blob(['x']); },
    };
    const result = await globalThis.AirdFileTransferHttp.uploadFile(file, {
      strategy: {
        profile: 'wireguard',
        uploadTransport: 'stream',
        rangeUploadConcurrency: 1,
      },
    });

    expect(open).toHaveBeenCalledWith('PUT', expect.stringContaining('/api/upload/range/'));
    expect(result.message).toMatch(/successful/i);
  });

  it('WireGuard concurrency is at least 4', () => {
    expect(globalThis.AirdFileTransferHttp.rangeUploadConcurrency({
      profile: 'wireguard',
      uploadTransport: 'stream',
      rangeUploadConcurrency: 1,
    })).toBe(4);
  });

  it('WireGuard download returns a native streaming URL without fetching', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await globalThis.AirdFileTransferHttp.downloadFile('folder/a.bin', {
      strategy: {
        profile: 'wireguard',
        downloadTransport: 'stream',
      },
    });

    expect(result.native).toBe(true);
    expect(result.url).toBe('/files/folder/a.bin?download=1');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
