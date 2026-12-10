// Adding a passkey, as the old page did (aird/static/js/webauthn.js): options
// from /api/webauthn/register/options, the browser's create(), then
// /api/webauthn/register/verify. The PRF extension is asked for where the
// browser has it (not on Android), so the passkey can unlock chat keys later.
import { getEngine } from '@engine';

type Json = Record<string, unknown>;

function toBuffer(text: string): ArrayBuffer {
  let b64 = text.replaceAll('-', '+').replaceAll('_', '/');
  b64 += '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.codePointAt(i) ?? 0;
  return out.buffer;
}

function toText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (const byte of bytes) bin += String.fromCodePoint(byte);
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function passkeysSupported(): boolean {
  return typeof globalThis.PublicKeyCredential === 'function' && typeof navigator.credentials?.create === 'function';
}

async function prfWanted(salt: unknown): Promise<boolean> {
  if (typeof salt !== 'string' || !salt || /Android/i.test(navigator.userAgent)) return false;
  const capabilities = (globalThis.PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Json> }).getClientCapabilities;
  if (!capabilities) return true;
  try {
    const caps = await capabilities.call(globalThis.PublicKeyCredential);
    return Boolean((caps as { publicKeyCredential?: { prf?: boolean } }).publicKeyCredential?.prf ?? caps['extension:prf']);
  } catch {
    return false;
  }
}

/** Ask the browser for a new passkey and save it. Rejects with a DOMException named NotAllowedError when cancelled. */
export async function addPasskey(nickname: string): Promise<void> {
  const http = getEngine().http;
  const options = await http.post<Json>('/api/webauthn/register/options', {});
  const { prfSalt, ...rest } = options;
  const user = rest['user'] as Json;
  const publicKey = {
    ...rest,
    challenge: toBuffer(String(rest['challenge'])),
    user: { ...user, id: toBuffer(String(user['id'])) },
    excludeCredentials: ((rest['excludeCredentials'] as Json[] | undefined) ?? []).map((item) => ({ ...item, id: toBuffer(String(item['id'])) })),
  } as unknown as PublicKeyCredentialCreationOptions;
  if (/Android/i.test(navigator.userAgent)) delete (publicKey as { extensions?: unknown }).extensions;
  if (await prfWanted(prfSalt)) {
    (publicKey as { extensions?: unknown }).extensions = { prf: { eval: { first: toBuffer(String(prfSalt)) } } };
  }
  const credential = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException('cancelled', 'NotAllowedError');
  const response = credential.response as AuthenticatorAttestationResponse;
  const transports = typeof response.getTransports === 'function' ? response.getTransports() : [];
  let prfCapable = false;
  try {
    const results = credential.getClientExtensionResults() as { prf?: { enabled?: boolean; results?: { first?: unknown } } };
    prfCapable = Boolean(results.prf?.enabled || results.prf?.results?.first);
  } catch {
    prfCapable = false;
  }
  await http.post('/api/webauthn/register/verify', {
    credential: {
      id: credential.id,
      rawId: toText(credential.rawId),
      type: credential.type,
      response: { clientDataJSON: toText(response.clientDataJSON), attestationObject: toText(response.attestationObject), transports },
      ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
    },
    prfCapable,
    nickname: nickname || null,
    transports,
  });
}
