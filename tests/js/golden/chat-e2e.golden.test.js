// Golden: normal chat encryption (chat-e2e.js) as main has it: the key backup
// file, the identity and public-key uploads, per-member key wraps, the
// conversation key upload, message payloads, and the HTML sanitiser. What
// main wrote must still open with today's code, and today's code must write
// the same shapes. See golden.js.
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECORDING, golden, readFixture, writeFixture } from './golden.js';

const TEXTS = ['hello', '', 'नमस्ते ✓ and 🎉', 'x'.repeat(5000)];
const MEMBERS = ['ana', 'bo'];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 9, 8, 0, 0), toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A new copy of chat-e2e.js with an empty browser database. */
async function fresh() {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  delete window.AirdChatE2E;
  delete window.__AIRD_CHAT_USER__;
  await import('/static/js/chat-e2e.js');
  return window.AirdChatE2E;
}

/** The chat server's e2e endpoints: answers GETs with *state*, keeps every write. */
function server(state = {}) {
  const writes = [];
  const api = async (path, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      writes.push({ path, method, body: JSON.parse(opts.body) });
      return {};
    }
    return path.endsWith('/e2e') ? structuredClone(state) : {};
  };
  return { api, writes };
}

async function signedIn(user, bundle) {
  const e2e = await fresh();
  await e2e.importBackup(bundle, user);
  return e2e;
}

async function newIdentity(user) {
  const e2e = await fresh();
  const { api, writes } = server();
  await e2e.init(user, api);
  await vi.waitFor(() => {
    if (!writes.some((write) => write.path === '/api/chat/e2e/keys')) throw new Error('not published yet');
  });
  return { e2e, bundle: await e2e.exportBackup(), writes };
}

const keysOf = (value) => Object.keys(value).sort();

describe('normal chat encryption, as main has it', () => {
  it.runIf(RECORDING)('records identities, a conversation and messages', async () => {
    const ana = await newIdentity('ana');
    const bo = await newIdentity('bo');
    const e2e = await signedIn('ana', ana.bundle);
    const { api, writes } = server({ keys: { ana: ana.bundle.publicJwk, bo: bo.bundle.publicJwk }, wraps: {} });
    expect(await e2e.ensureConversation(api, 'c1', MEMBERS)).toBeTruthy();
    const messages = [];
    for (const text of TEXTS) messages.push({ text, payload: await e2e.encrypt('c1', text) });
    writeFixture('chat-e2e', {
      identities: { ana: ana.bundle, bo: bo.bundle },
      uploads: ana.writes,
      conversation: { id: 'c1', writes },
      messages,
      signature: { text: 'golden', sig: await e2e.signText('golden') },
    });
  });

  it.skipIf(RECORDING)("opens main's messages through a member's key wrap", async () => {
    const recorded = readFixture('chat-e2e');
    const [put] = recorded.conversation.writes;
    const e2e = await signedIn('bo', recorded.identities.bo);
    const { api, writes } = server({ keys: { ana: recorded.identities.ana.publicJwk, bo: recorded.identities.bo.publicJwk }, wraps: put.body.wraps });
    expect(await e2e.ensureConversation(api, 'c1', MEMBERS)).toBeTruthy();
    for (const { text, payload } of recorded.messages) expect(await e2e.decrypt('c1', payload)).toBe(text);
    // The server had wraps but no key: bo uploads the key and keeps every wrap as it was.
    expect(writes).toEqual([{ path: put.path, method: 'PUT', body: { conv_key: put.body.conv_key, wraps: put.body.wraps } }]);
  });

  it.skipIf(RECORDING)("opens main's messages with the server's conversation key", async () => {
    const recorded = readFixture('chat-e2e');
    const e2e = await signedIn('ana', recorded.identities.ana);
    const { api } = server({ conv_key: recorded.conversation.writes[0].body.conv_key });
    await e2e.ensureConversation(api, 'c1', MEMBERS);
    for (const { text, payload } of recorded.messages) expect(await e2e.decrypt('c1', payload)).toBe(text);
    await expect(e2e.decrypt('c1', { ...recorded.messages[0].payload, v: 2 })).rejects.toThrow();
    await expect(e2e.decrypt('other', recorded.messages[0].payload)).rejects.toThrow();
  });

  it.skipIf(RECORDING)('writes the same shapes main wrote', async () => {
    const recorded = readFixture('chat-e2e');
    const { ana, bo } = recorded.identities;
    const e2e = await signedIn('ana', ana);
    const { api, writes } = server({ keys: { ana: ana.publicJwk, bo: bo.publicJwk }, wraps: {} });
    await e2e.ensureConversation(api, 'c2', MEMBERS);
    const [mine] = writes;
    const [theirs] = recorded.conversation.writes;
    expect(mine.path).toBe(theirs.path.replace('/c1/', '/c2/'));
    expect(keysOf(mine.body)).toEqual(keysOf(theirs.body));
    for (const name of MEMBERS) {
      expect(keysOf(mine.body.wraps[name])).toEqual(keysOf(theirs.body.wraps[name]));
      expect(keysOf(mine.body.wraps[name].epk)).toEqual(keysOf(theirs.body.wraps[name].epk));
      expect(mine.body.wraps[name].kid).toBe(theirs.body.wraps[name].kid);
      expect(mine.body.wraps[name].v).toBe(1);
    }
    const payload = await e2e.encrypt('c2', 'round trip');
    expect(keysOf(payload)).toEqual(keysOf(recorded.messages[0].payload));
    expect(atob(payload.iv)).toHaveLength(12);

    const other = await signedIn('bo', bo);
    await other.ensureConversation(server({ keys: { ana: ana.publicJwk, bo: bo.publicJwk }, wraps: mine.body.wraps }).api, 'c2', MEMBERS);
    expect(await other.decrypt('c2', payload)).toBe('round trip');
  });

  it.skipIf(RECORDING)('keeps the backup file, uploads and signatures', async () => {
    const recorded = readFixture('chat-e2e');
    const e2e = await signedIn('ana', recorded.identities.ana);
    expect({ ...(await e2e.exportBackup()), exported_at: 'x' }).toEqual({ ...recorded.identities.ana, exported_at: 'x' });
    await expect(e2e.importBackup({ ...recorded.identities.bo }, 'ana')).rejects.toThrow();
    await expect(e2e.importBackup({ ...recorded.identities.ana, kind: 'other' }, 'ana')).rejects.toThrow();

    const cy = await newIdentity('cy');
    expect(cy.writes.map(({ path, method }) => [path, method])).toEqual(recorded.uploads.map(({ path, method }) => [path, method]));
    cy.writes.forEach((write, index) => {
      expect(keysOf(write.body)).toEqual(keysOf(recorded.uploads[index].body));
    });
    const backup = cy.writes.find((write) => write.path === '/api/chat/e2e/identity').body.backup;
    const recordedBackup = recorded.uploads.find((write) => write.path === '/api/chat/e2e/identity').body.backup;
    expect(keysOf(backup)).toEqual(keysOf(recordedBackup));
    expect(backup).not.toHaveProperty('privateJwk');

    const { ecdsaVerify } = await import('/static/js/core/chat-crypto.js');
    const { text, sig } = recorded.signature;
    expect(await ecdsaVerify(recorded.identities.ana.publicJwk, new TextEncoder().encode(text), sig)).toBe(true);
  });

  it('cleans message HTML, finds mentions and names backup files the same way', async () => {
    const e2e = await fresh();
    golden('chat-e2e-text', {
      sanitized: [
        '<p>Hi <b>there</b> <i>you</i> <em>all</em> <strong>!</strong><br></p>',
        '<a href="https://ex.test/a" title="t" onclick="x()" class="c">ok</a>',
        '<a href="javascript:alert(1)">bad</a> <a href="mailto:a@b.test">mail</a> <a href="/rel">rel</a>',
        '<script>alert(1)</script><img src=x onerror=alert(1)><code>c</code><!-- note -->',
        '<div><span style="color:red">nested <u>tags</u></span></div>',
      ].map((html) => e2e.sanitizeHtml(html)),
      mentions: [
        e2e.extractMentions('hi @ana and @bo and @ana again, not @cy', ['ana', 'bo']),
        e2e.extractMentions('@ana.lima@example.com @bo_2 @x-y', ['ana.lima@example.com', 'bo_2', 'x-y']),
        e2e.extractMentions('', null),
      ],
      filenames: [e2e.backupFilename('ana'), e2e.backupFilename('ana lima/../x'), e2e.backupFilename('')],
    });
  });
});
