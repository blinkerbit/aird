// The old nav's incoming-call hook for Android app builds with the AndroidHost
// bridge: chat-notify.js dispatches aird-call-invite on window, so the hook
// must listen there (it listened on document and never fired).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const template = readFileSync(path.join(root, 'aird/templates/_app_nav_header.html'), 'utf8');

function hookScript() {
  const blocks = [...template.matchAll(/<script nonce="\{\{ csp_nonce \}\}">([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  const block = blocks.find((text) => text.includes('__AIRD_NATIVE_CALL_HOOKED__'));
  if (!block) throw new Error('The call hook script is missing from _app_nav_header.html.');
  return block;
}

const host = { onIncomingCall: vi.fn(), onCallEnded: vi.fn() };

function invite(detail) {
  globalThis.dispatchEvent(new CustomEvent('aird-call-invite', { detail }));
}

describe('old nav call hook (AndroidHost app builds)', () => {
  beforeAll(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 15) AirdAndroid/1.0', configurable: true });
    globalThis.AndroidHost = host;
    new Function(hookScript())();
  });

  it('rings the app for a call invite dispatched on window', () => {
    invite({ type: 'call_invite', conversation_id: 'c1', call_id: 'k1', from: 'Ben', mode: 'video' });
    expect(host.onIncomingCall).toHaveBeenCalledWith('Ben', 'video', 'c1', 'k1');
  });

  it('tells the app when the call ends or is declined', () => {
    invite({ type: 'call_end', conversation_id: 'c1' });
    invite({ type: 'call_decline', conversation_id: 'c2' });
    expect(host.onCallEnded).toHaveBeenNthCalledWith(1, 'c1');
    expect(host.onCallEnded).toHaveBeenNthCalledWith(2, 'c2');
  });

  it('hooks once, however many times the script runs', () => {
    new Function(hookScript())();
    invite({ type: 'call_invite', conversation_id: 'c3', call_id: 'k3', from: 'Cleo', mode: 'audio' });
    expect(host.onIncomingCall).toHaveBeenCalledTimes(1);
  });
});
