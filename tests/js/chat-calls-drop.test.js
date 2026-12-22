// When the last other person goes from a call: a hang-up ends it after 3 s, a
// dropped connection (a phone moving between Wi-Fi and mobile data) waits 20 s
// for them to come back.
import { describe, expect, it } from 'vitest';
import { REMOTE_DROP_MS, REMOTE_LEFT_MS, remoteDropText, remoteDropWait } from '/static/js/chat-calls.js';

describe('waiting for someone who went', () => {
  it('ends soon when they left on purpose', () => {
    // CLIENT_INITIATED, PARTICIPANT_REMOVED, ROOM_DELETED, ROOM_CLOSED, USER_UNAVAILABLE, USER_REJECTED
    for (const reason of [1, 4, 5, 10, 11, 12]) expect(remoteDropWait(reason)).toBe(REMOTE_LEFT_MS);
    expect(REMOTE_LEFT_MS).toBe(3000);
  });

  it('waits 20 s when their connection dropped or the reason is unknown', () => {
    // CONNECTION_TIMEOUT, SIGNAL_CLOSE, DUPLICATE_IDENTITY (they rejoined), MEDIA_FAILURE, no reason
    for (const reason of [14, 9, 2, 15, undefined, 0]) expect(remoteDropWait(reason)).toBe(REMOTE_DROP_MS);
    expect(REMOTE_DROP_MS).toBe(20000);
  });

  it('says who it is waiting for', () => {
    expect(remoteDropText('LSVK')).toBe("LSVK's connection dropped. Waiting for them to come back…");
    expect(remoteDropText('')).toBe("The other person's connection dropped. Waiting for them to come back…");
  });
});
