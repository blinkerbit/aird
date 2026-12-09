// Golden: the kept engines' frames, handled frame types, key-derivation
// strings and storage names as main has them (wire-inventory.js). Today's
// code may add to them but not drop or rename any. See golden.js.
import { describe, expect, it } from 'vitest';
import { RECORDING, readFixture, staticJsRoot, writeFixture } from './golden.js';
import { inventory, inventoryOf, lost } from './wire-inventory.js';

describe('wire formats, as main has them', () => {
  it.runIf(RECORDING)('records what main sends, handles and stores', () => {
    writeFixture('wire-inventory', inventory(staticJsRoot()));
  });

  it.skipIf(RECORDING)('still sends, handles and stores all of it', () => {
    expect(lost(readFixture('wire-inventory'), inventory(staticJsRoot()))).toEqual([]);
  });

  it('notices a dropped frame, key, handler, constant or storage name', () => {
    const before = {
      'x.js': inventoryOf(`
        ws.send({ type: 'chat_send', conversation_id: c, body });
        if (msg.type === 'chat_message') show(msg);
        switch (data?.type) { case 'call_invite': ring(); }
        const INFO = new TextEncoder().encode('aird-chat-e2e-v1');
        localStorage.setItem('aird.chat.sound', 'on');
        const DB_NAME = 'aird-chat-e2e';
        indexedDB.open(DB_NAME, 1);
        sessionStorage.getItem(\`share_token_\${sid}\`);
        el.append(Object.assign(document.createElement('input'), { type: 'checkbox' }));
      `),
    };
    expect(before['x.js']).toEqual({
      sends: { chat_send: ['body', 'conversation_id', 'type'] },
      handles: ['call_invite', 'chat_message'],
      constants: ['aird-chat-e2e-v1'],
      storage: ['aird.chat.sound', 'indexedDB:aird-chat-e2e', 'share_token_*'],
    });
    const after = { 'x.js': inventoryOf("ws.send({ type: 'chat_send', conversation_id: c, extra: 1 }); if (m.type === 'chat_message') {}") };
    expect(lost(before, after)).toEqual([
      'x.js: chat_send lost "body"',
      'x.js: handles lost "call_invite"',
      'x.js: constants lost "aird-chat-e2e-v1"',
      'x.js: storage lost "aird.chat.sound"',
      'x.js: storage lost "indexedDB:aird-chat-e2e"',
      'x.js: storage lost "share_token_*"',
    ]);
    expect(lost(before, {})).toEqual(['x.js: file is gone']);
  });
});
