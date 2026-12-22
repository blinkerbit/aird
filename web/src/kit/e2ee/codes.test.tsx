// QR codes drawn and read back, the kit's words (with the BIP-39 checksum),
// the passphrase meter, error words, and the camera scanner's states.
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { e2eeErrorCode, e2eeErrorText } from './errors';
import { QR_QUIET, QrCode, qrModules, qrPath, qrRuns, type QrModules } from './qr';
import { canvasDecoder, makeDecoder, QrScanner } from './scan';
import { PassphraseFields, passphraseProblem, passphraseReady, passphraseStrength, StrengthMeter } from './strength';
import { checkWords, DEVICE_WORDS, KIT_WORDS, splitWords } from './words';

/** The all-zero 24-word kit: 23 × "abandon" and "art" (a known BIP-39 vector). */
const ZERO_KIT = `${'abandon '.repeat(23)}art`;

/** RGBA pixels of a QR code, `scale` pixels a module, quiet zone included. */
function pixels(modules: QrModules, scale = 4): { data: Uint8ClampedArray; side: number } {
  const side = (modules.size + QR_QUIET * 2) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const row = Math.floor(y / scale) - QR_QUIET;
      const col = Math.floor(x / scale) - QR_QUIET;
      if (row < 0 || col < 0 || row >= modules.size || col >= modules.size || !modules.dark(row, col)) continue;
      data.fill(0, (y * side + x) * 4, (y * side + x) * 4 + 3);
    }
  }
  return { data, side };
}

describe('QR codes', () => {
  it('runs cover exactly the dark modules', () => {
    const modules = qrModules('aird-approve:dev-1:abc');
    let dark = 0;
    for (let row = 0; row < modules.size; row += 1) for (let col = 0; col < modules.size; col += 1) if (modules.dark(row, col)) dark += 1;
    expect(qrRuns(modules).reduce((sum, [, , length]) => sum + length, 0)).toBe(dark);
    expect(modules.size % 4).toBe(1); // 21, 25, 29, … modules a side
  });

  it('draws one path with the quiet zone', () => {
    const { size, path } = qrPath('hello');
    expect(size).toBe(qrModules('hello').size + 2 * QR_QUIET);
    expect(path.startsWith(`M${QR_QUIET} ${QR_QUIET}h`)).toBe(true);
    render(<QrCode text="hello" label="Code to approve this device" />);
    const svg = screen.getByRole('img', { name: 'Code to approve this device' });
    expect(svg.getAttribute('viewBox')).toBe(`0 0 ${size} ${size}`);
    expect(svg.querySelector('path')?.getAttribute('d')).toBe(path);
  });

  it('jsqr reads back what was drawn (the camera fallback)', async () => {
    const text = 'aird-approve:3f9a:Zm9vYmFy';
    const { data, side } = pixels(qrModules(text));
    const context = {
      drawImage: vi.fn(),
      getImageData: (_x: number, _y: number, width: number, height: number) => ({ data, width, height }),
    };
    const canvas = { width: 0, height: 0, getContext: () => context } as unknown as HTMLCanvasElement;
    const decode = await canvasDecoder(canvas);
    const video = { videoWidth: side, videoHeight: side } as HTMLVideoElement;
    await expect(decode?.(video)).resolves.toBe(text);
    expect(context.drawImage).toHaveBeenCalledWith(video, 0, 0, side, side);
    // A video with no frame yet reads as nothing.
    await expect(decode?.({ videoWidth: 0, videoHeight: 0 } as HTMLVideoElement)).resolves.toBeNull();
  });
});

describe('words', () => {
  it('splits words however they were typed', () => {
    expect(splitWords('1. Abandon, 2) ABILITY\n3 able')).toEqual(['abandon', 'ability', 'able']);
  });

  it('accepts a kit whose checksum fits', async () => {
    const check = await checkWords(ZERO_KIT, KIT_WORDS);
    expect(check).toMatchObject({ complete: true, valid: true, unknown: [] });
  });

  it('refuses 24 known words whose checksum does not fit', async () => {
    const check = await checkWords('abandon '.repeat(24), KIT_WORDS);
    expect(check).toMatchObject({ complete: true, valid: false });
  });

  it('points at unknown words and counts as it goes', async () => {
    const check = await checkWords('abandon abilty able', KIT_WORDS);
    expect(check).toMatchObject({ unknown: [1], complete: false, valid: false });
    expect(check.words).toHaveLength(3);
  });

  it('six device words need no checksum', async () => {
    await expect(checkWords('zoo zone youth wrist wrap worth', DEVICE_WORDS)).resolves.toMatchObject({ complete: true, valid: true });
  });
});

describe('passphrase strength', () => {
  it('refuses under 10 characters and plain runs', () => {
    expect(passphraseProblem('short')).toBe('Use at least 10 characters.');
    expect(passphraseStrength('aaaaaaaaaaaa')).toBe(0);
    expect(passphraseProblem('aaaaaaaaaaaa')).toBe('Too easy to guess. Add more words.');
    expect(passphraseProblem('1234567890')).not.toBeNull();
  });

  it('rates longer, varied passphrases higher', () => {
    const weak = passphraseStrength('sunflower7');
    const strong = passphraseStrength('purple tractor Mango 41 seaside');
    expect(strong).toBeGreaterThan(weak);
    expect(strong).toBe(4);
    expect(passphraseProblem('purple tractor Mango 41 seaside')).toBeNull();
  });

  it('shows a meter that follows the passphrase', () => {
    const { rerender } = render(<StrengthMeter passphrase="" />);
    expect(screen.getByRole('meter', { name: 'Passphrase strength' }).getAttribute('aria-valuetext')).toBe('Nothing typed yet');
    rerender(<StrengthMeter passphrase="purple tractor Mango 41 seaside" />);
    const meter = screen.getByRole('meter');
    expect(meter.getAttribute('aria-valuenow')).toBe('4');
    expect(meter.querySelectorAll('.is-lit')).toHaveLength(4);
  });

  it('PassphraseFields says what is still wrong', async () => {
    function Harness() {
      const [one, setOne] = useState('');
      const [two, setTwo] = useState('');
      const [tried, setTried] = useState(false);
      return (
        <>
          <PassphraseFields passphrase={one} again={two} onPassphrase={setOne} onAgain={setTwo} tried={tried} />
          <button type="button" onClick={() => setTried(true)}>
            Save
          </button>
          <output>{passphraseReady(one, two) ? 'ready' : 'not ready'}</output>
        </>
      );
    }
    render(<Harness />);
    const first = screen.getByLabelText('Passphrase', { selector: 'input' });
    const second = screen.getByLabelText('Type it again', { selector: 'input' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Use at least 10 characters.')).toBeTruthy();
    fireEvent.input(first, { target: { value: 'purple tractor Mango 41' } });
    fireEvent.input(second, { target: { value: 'purple tractor' } });
    expect(await screen.findByText("The two don't match.")).toBeTruthy();
    expect(screen.getByText('not ready')).toBeTruthy();
    fireEvent.input(second, { target: { value: 'purple tractor Mango 41' } });
    expect(await screen.findByText('ready')).toBeTruthy();
  });
});

describe('error words', () => {
  const libraryError = (code: string) => Object.assign(new Error(`e2ee: ${code}`), { name: 'E2EEError', code });

  it('maps lib/e2ee codes', () => {
    expect(e2eeErrorText(libraryError('wrong_secret'))).toBe("That passphrase didn't work. Check it and try again.");
    expect(e2eeErrorText(libraryError('bad_kit'))).toBe("Those words didn't work. Check them against your kit.");
    expect(e2eeErrorCode(libraryError('passkey_cancelled'))).toBe('cancelled');
    expect(e2eeErrorCode(libraryError('fingerprint_mismatch'))).toBe('fingerprint_mismatch');
  });

  it('maps server codes, passkey prompts and the engine’s generic codes', () => {
    expect(e2eeErrorCode(Object.assign(new Error('last_unlock'), { code: 'conflict' }))).toBe('last_unlock');
    expect(e2eeErrorCode(Object.assign(new Error('missing_wraps: bo'), { code: 'conflict' }))).toBe('');
    expect(e2eeErrorCode(Object.assign(new Error('x'), { name: 'NotAllowedError' }))).toBe('cancelled');
    expect(e2eeErrorCode(Object.assign(new Error('Failed to fetch'), { code: 'offline' }))).toBe('offline');
  });

  it('falls back to a general line', () => {
    expect(e2eeErrorText(new Error('boom'))).toBe("That didn't work. Try again.");
    expect(e2eeErrorText(null)).toBe("That didn't work. Try again.");
  });
});

describe('QrScanner', () => {
  const realMedia = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices');
  afterEach(() => {
    if (realMedia) Object.defineProperty(globalThis.navigator, 'mediaDevices', realMedia);
    else Reflect.deleteProperty(globalThis.navigator, 'mediaDevices');
    Reflect.deleteProperty(globalThis, 'BarcodeDetector');
  });

  const camera = (getUserMedia: () => Promise<MediaStream>) => Object.defineProperty(globalThis.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });

  it('says when there is no camera', async () => {
    Object.defineProperty(globalThis.navigator, 'mediaDevices', { configurable: true, value: undefined });
    render(<QrScanner hint="Point at the code" onCode={() => undefined} />);
    expect((await screen.findByRole('alert')).textContent).toContain("There's no camera to use here");
  });

  it('says when the camera is blocked', async () => {
    camera(() => Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' })));
    render(<QrScanner hint="Point at the code" onCode={() => undefined} />);
    expect((await screen.findByRole('alert')).textContent).toContain('The camera is blocked');
  });

  it('reads a code with BarcodeDetector, then stops the camera', async () => {
    const stopTrack = vi.fn();
    const stream = Object.assign(new MediaStream(), { getTracks: () => [{ stop: stopTrack }] });
    camera(() => Promise.resolve(stream));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    let reads = 0;
    class FakeDetector {
      static readonly getSupportedFormats = () => Promise.resolve(['qr_code']);
      detect() {
        reads += 1;
        return Promise.resolve(reads < 2 ? [] : [{ rawValue: 'aird-approve:abc' }]);
      }
    }
    Object.defineProperty(globalThis, 'BarcodeDetector', { configurable: true, value: FakeDetector });
    const onCode = vi.fn();
    render(<QrScanner hint="Point at the code" onCode={onCode} />);
    await waitFor(() => expect(onCode).toHaveBeenCalledWith('aird-approve:abc'));
    expect(stopTrack).toHaveBeenCalled();
    expect(onCode).toHaveBeenCalledOnce();
  });

  it('uses BarcodeDetector only when it reads QR codes', async () => {
    class OnlyEan {
      static readonly getSupportedFormats = () => Promise.resolve(['ean_13']);
      detect() {
        return Promise.resolve([]);
      }
    }
    Object.defineProperty(globalThis, 'BarcodeDetector', { configurable: true, value: OnlyEan });
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    await expect(makeDecoder()).resolves.toBeNull();
    expect(spy).toHaveBeenCalled();
  });
});
