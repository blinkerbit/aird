// Smaller pieces: request signatures (builder A's vector), device fingerprints
// and words, device names, the kit's words, field and push size rules, the
// passkey method with a stand-in authenticator, and the grants backoff.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findWords, kitText, secretToWords, wordsToSecret } from './account/kit';
import { deviceSig } from './api';
import { b64u, fromB64u, utf8 } from './crypto/bytes';
import { L } from './crypto/label';
import { testDrbg } from './crypto/random';
import { edPublic, edVerifyRaw } from './crypto/sign';
import { kemKeyPair } from './crypto/kem';
import { approveQr, deviceFingerprint, fingerprintWords, parseApproveQr, qrMatches, wordsMatch } from './devices/fingerprint';
import { guessDeviceName } from './devices/name';
import { cutUtf8, fitPush, isSealed, PUSH_MAX_BYTES, sealedEpoch } from './spaces/sealed';
import { FakeKeysServer } from './testing/fake-server';
import { closeAll, openBrowser, type Browser } from './testing/browsers';

const rng = testDrbg('units.test');

describe('device-signed requests (format §3.0)', () => {
  it("matches builder A's vector", () => {
    const seed = new Uint8Array(32).fill(1);
    expect(b64u(edPublic(seed))).toBe('iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w');
    const header = deviceSig(seed, 'POST', '/api/keys/devices/AAAAAAAAAAAAAAAAAAAAAA/approve', utf8('{"via":"passphrase"}'), 1766188800000);
    expect(header).toBe('1766188800000._G1hOhgtbcbBYqsVepBmaSuRNYXSV_o0wr4E3p-DlxouB9PyMGHYw-AyYdFLL_TNKuYAw499MgphPiIe2dx4Bw');
    const signed = utf8('aird-e2ee/v1/req|POST|/api/keys/devices/AAAAAAAAAAAAAAAAAAAAAA/approve|1766188800000|1gMSDUppd-DSaAMDS0KtFirDYOb9aHVBiX9IESfhvIE');
    expect(edVerifyRaw(edPublic(seed), signed, header.split('.')[1])).toBe(true);
  });

  it('covers the method, the exact path with its query, the time and the body', () => {
    const seed = rng(32);
    const base = deviceSig(seed, 'POST', '/api/keys/spaces/list%3Aa/epochs', utf8('{}'), 5);
    expect(deviceSig(seed, 'PUT', '/api/keys/spaces/list%3Aa/epochs', utf8('{}'), 5)).not.toBe(base);
    expect(deviceSig(seed, 'POST', '/api/keys/spaces/list:a/epochs', utf8('{}'), 5)).not.toBe(base);
    expect(deviceSig(seed, 'POST', '/api/keys/spaces/list%3Aa/epochs', utf8('{} '), 5)).not.toBe(base);
    expect(deviceSig(seed, 'POST', '/api/keys/spaces/list%3Aa/epochs', utf8('{}'), 6)).not.toBe(base);
    const empty = deviceSig(seed, 'DELETE', '/api/keys/devices/x', new Uint8Array(0), 7);
    const message = L('req|DELETE|/api/keys/devices/x|7|47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU');
    expect(edVerifyRaw(edPublic(seed), message, empty.split('.')[1])).toBe(true);
  });
});

describe('device fingerprints', () => {
  const record = () => ({ user: 'asha', id: b64u(rng(16)), enc: b64u(kemKeyPair(rng(32)).publicKey), ed: b64u(edPublic(rng(32))) });

  it('QR and six words both name the device keys', () => {
    const r = record();
    const fp = deviceFingerprint(r);
    const qr = approveQr(r);
    const parsed = parseApproveQr(qr);
    expect(parsed).toMatchObject({ user: 'asha', id: r.id });
    expect(qrMatches(r, parsed.fp16)).toBe(true);
    expect(qrMatches(record(), parsed.fp16)).toBe(false);
    const words = fingerprintWords(fp);
    expect(words).toHaveLength(6);
    expect(wordsMatch(r, words.map((w) => ` ${w.toUpperCase()} `))).toBe(true);
    expect(wordsMatch(r, [...words.slice(0, 5), words[5] === 'zoo' ? 'abandon' : 'zoo'])).toBe(false);
    expect(wordsMatch(r, words.slice(0, 5))).toBe(false);
    expect(() => parseApproveQr('aird-approve:2:asha:x:y')).toThrow();
    expect(() => parseApproveQr(qr + 'A')).toThrow();
  });
});

describe('device names', () => {
  it('names common browsers and systems', () => {
    expect(guessDeviceName('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox on Linux');
    expect(guessDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1')).toBe('Safari on iPhone');
    expect(guessDeviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0')).toBe('Edge on Windows');
    expect(guessDeviceName('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36')).toBe('Chrome on Android');
    expect(guessDeviceName('')).toBe('Browser');
  });
});

describe('the recovery kit', () => {
  it('24 words round-trip and are found inside pasted text', () => {
    const secret = rng(32);
    const words = secretToWords(secret);
    expect(words).toHaveLength(24);
    expect(b64u(wordsToSecret(words))).toBe(b64u(secret));
    const text = kitText(words, { host: 'aird.test', user: 'asha', created: 1766188800000 });
    expect(text).toContain('asha');
    expect(findWords(`Here it is:\n${text}\nthanks`)).toEqual(words);
    expect(b64u(wordsToSecret(text))).toBe(b64u(secret));
    expect(findWords('not a kit')).toBeNull();
    expect(() => wordsToSecret(words.slice(1).join(' '))).toThrow();
  });
});

describe('sealed values and push text', () => {
  it('recognises the sealed form and its epoch', () => {
    const value = `e2e1.12.${b64u(rng(12))}.${b64u(rng(20))}`;
    expect(isSealed(value)).toBe(true);
    expect(sealedEpoch(value)).toBe(12);
    expect(isSealed('e2e1.x.aaaa.bbbb')).toBe(false);
    expect(isSealed('hello')).toBe(false);
    expect(isSealed(null)).toBe(false);
  });

  it('cuts UTF-8 on a character boundary and fits a push under 3 KB', () => {
    expect(cutUtf8('héllo', 6)).toBe('héllo');
    expect(cutUtf8('héllo', 5)).toBe('h…');
    expect(utf8(cutUtf8('😀'.repeat(100), 50)).length).toBeLessThanOrEqual(50);
    const fitted = fitPush({ title: 't'.repeat(500), body: '日本'.repeat(3000), url: '/x' }, 'list:abc');
    expect(utf8(JSON.stringify(fitted)).length).toBeLessThan(PUSH_MAX_BYTES);
    expect(fitted.url).toBe('/x');
  });
});

describe('passkey unlock (WebAuthn PRF)', () => {
  let opened: Browser[] = [];
  afterEach(async () => {
    vi.unstubAllGlobals();
    await closeAll(opened);
    opened = [];
  });

  /** A stand-in authenticator: PRF output = SHA-256-ish of (credential, salt), stable across calls. */
  function authenticator() {
    const credentials = new Map<string, Uint8Array>();
    const prf = (id: string, salt: Uint8Array) => {
      const out = new Uint8Array(32);
      const key = credentials.get(id)!;
      for (let i = 0; i < 32; i++) out[i] = key[i]! ^ salt[i]!;
      return out;
    };
    const result = (id: string, first: Uint8Array | null) => ({
      rawId: fromB64u(id).buffer,
      getClientExtensionResults: () => ({ prf: first ? { enabled: true, results: { first: first.buffer } } : { enabled: true } }),
    });
    const container = {
      create: vi.fn((_options: CredentialCreationOptions) => {
        const id = b64u(rng(16));
        credentials.set(id, rng(32));
        return Promise.resolve(result(id, null)); // like Chrome: PRF enabled, no output at creation
      }),
      get: vi.fn((options: CredentialRequestOptions) => {
        const allowed = options.publicKey!.allowCredentials!.map((c) => b64u(new Uint8Array(c.id as ArrayBuffer)));
        const id = allowed.find((x) => credentials.has(x));
        if (!id) return Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
        const byCredential = (options.publicKey!.extensions as { prf: { evalByCredential: Record<string, { first: Uint8Array }> } }).prf.evalByCredential;
        return Promise.resolve(result(id, prf(id, byCredential[id]!.first)));
      }),
    };
    vi.stubGlobal('navigator', { credentials: container, userAgent: 'test' });
    vi.stubGlobal('PublicKeyCredential', { getClientCapabilities: () => Promise.resolve({ 'extension:prf': true }) });
    return container;
  }

  it('sets up with a passkey, then unlocks a new browser with it', async () => {
    const container = authenticator();
    const server = new FakeKeysServer();
    const first = await openBrowser(server, 'asha');
    opened.push(first);
    expect(await first.lib.passkeyPrfSupported()).toBe(true);
    await first.run(async (lib) => {
      await lib.startE2EE();
      await lib.setUp({ passkey: true });
    });
    const unlocks = [...server.accounts.get('asha')!.unlocks.values()];
    expect(unlocks.map((u) => u.kind).sort((a, b) => a.localeCompare(b))).toEqual(['passkey', 'recovery']);
    const create = container.create.mock.calls[0]![0].publicKey!;
    expect(create.rp.id).toBe('aird.test');
    expect(create.extensions?.prf).toBeTruthy();

    const second = await openBrowser(server, 'asha');
    opened.push(second);
    await second.run(async (lib) => {
      await lib.startE2EE();
      await lib.unlockWithPasskey();
    });
    expect(second.lib.e2ee.state.value).toBe('on');
    const get = container.get.mock.calls.at(-1)![0].publicKey!;
    expect(get.allowCredentials).toHaveLength(1);
    expect(get.userVerification).toBe('required');
  });

  it('a cancelled prompt is passkey_cancelled; no PRF is passkey_unsupported', async () => {
    const container = authenticator();
    const server = new FakeKeysServer();
    const first = await openBrowser(server, 'asha');
    opened.push(first);
    container.create.mockImplementationOnce(() => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })));
    await first.run((lib) => lib.startE2EE());
    await expect(first.run((lib) => lib.setUp({ passkey: true }))).rejects.toMatchObject({ code: 'passkey_cancelled' });
    expect(server.accounts.has('asha')).toBe(false);
    vi.stubGlobal('PublicKeyCredential', { getClientCapabilities: () => Promise.resolve({}) });
    expect(await first.lib.passkeyPrfSupported()).toBe(false);
  });
});

describe('the grants worker', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('backs off on errors: 2, 4, 8 minutes, then 15 (the cap)', async () => {
    vi.useFakeTimers();
    const server = new FakeKeysServer();
    const browser = await openBrowser(server, 'asha');
    const calls: number[] = [];
    browser.lib.configureE2EE({
      http: {
        request: () => {
          calls.push(Date.now());
          return Promise.reject(Object.assign(new Error('down'), { status: 503, code: 'unavailable' }));
        },
      },
    });
    const { startGrants, stopGrants, GRANTS_POLL_MS } = browser.grants;
    expect(GRANTS_POLL_MS).toBe(60_000);
    // A session is needed for runGrants to call out; fake one.
    const session = await import('./account/session');
    session.setSession({ user: 'asha', device: { id: 'd' } as never, amk: new Uint8Array(32), keyring: {} as never });
    session.stateSignal.value = 'on';
    startGrants();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    stopGrants();
    session.clearSession();
    const gaps = calls.slice(1).map((at, i) => Math.round((at - calls[i]!) / 60_000));
    expect(gaps.slice(0, 5)).toEqual([2, 4, 8, 15, 15]);
  });
});
