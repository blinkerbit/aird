// Web push on this device, as the old Profile page set it up (static/js/pwa.js):
// the browser's permission, a PushSubscription for the server's VAPID key, and
// /api/pwa/push-subscribe. Pushes then follow the person's quiet hours and each
// section's own notification settings.
import { getEngine, isEngineError } from '@engine';

export type PushState = 'unsupported' | 'denied' | 'on' | 'off';

export class PushError extends Error {
  constructor(readonly reason: 'denied' | 'unsupported' | 'unconfigured' | 'no-worker') {
    super(reason);
    this.name = 'PushError';
  }
}

function supported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in globalThis && 'Notification' in globalThis;
}

export async function pushState(): Promise<PushState> {
  if (!supported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  return subscription && Notification.permission === 'granted' ? 'on' : 'off';
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const b64 = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replaceAll('-', '+').replaceAll('_', '/');
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.codePointAt(i) ?? 0;
  return out;
}

async function worker(): Promise<ServiceWorkerRegistration> {
  const waited = new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000));
  const registration = await Promise.race([navigator.serviceWorker.ready, waited]);
  if (!registration) throw new PushError('no-worker');
  return registration;
}

export async function turnPushOn(): Promise<void> {
  if (!supported()) throw new PushError('unsupported');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new PushError('denied');
  const http = getEngine().http;
  let publicKey: string;
  try {
    publicKey = (await http.get<{ readonly publicKey: string }>('/api/pwa/vapid-public-key')).publicKey;
  } catch (error) {
    if (isEngineError(error) && error.status === 503) throw new PushError('unconfigured');
    throw error;
  }
  const registration = await worker();
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
  await http.post('/api/pwa/push-subscribe', subscription.toJSON());
}

export async function turnPushOff(): Promise<void> {
  if (!supported()) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  try {
    await getEngine().http.post('/api/pwa/push-unsubscribe', { endpoint: subscription.endpoint });
  } finally {
    await subscription.unsubscribe();
  }
}
