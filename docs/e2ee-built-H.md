# E2EE builder H: calls

Calls in end-to-end chats and meetings are end-to-end encrypted with LiveKit E2EE, only while the `e2ee` flag
is on and only when the call's space (`chat:<conversationId>`, `meet:<meetId>`) is end-to-end. With the flag
off, or in a plain chat or meeting, calls are exactly as before: the server never answers 409, so nothing new
loads or runs.

Nothing here was tried on a real call (the rules forbid starting one). Everything is covered by unit tests with
a fake LiveKit; see "Try on real devices" below.

## The key rule (also in docs/e2ee-format.md §10)

- `callKey_e = hkdf(sub(K_e,"call"), "", L("call|" + roomName))`, 32 bytes: B's `space(id).callKey(room, epoch)`.
  - `roomName`: `aird-call-<callId>` for a chat call (the token answer's `room`), `aird-meet-<meetId>` for a
    meeting (the device works it out; the server names its rooms the same way).
  - The space is the one the device works out (`chat:<the conversation it is calling>`, `meet:<the meeting it
    is joining>`), never the server's `e2ee.space`: a server can't make a device use another space's key.
- LiveKit gets the **string** `b64u(callKey_e)` (43 characters). Both SDKs make the frame key from a string the
  same way: PBKDF2-SHA-256, 100 000 iterations, salt `"LKFrameEncryptionKey"`, AES-GCM 128. (The web SDK would
  use HKDF for raw bytes; Android has no HKDF path, so bytes would not interoperate.)
- Shared-key mode, ring of 16 (LiveKit's default on both), **key index = epoch % 16**. No automatic ratchet, no
  failure tolerance: web `sharedKey: true, ratchetWindowSize: 0, failureTolerance: -1, keyringSize: 16`.
- Everyone sends with the newest epoch's key they hold. On a newer epoch during the call (someone left the chat
  or meeting, B rotates): set the new key at its index as the current (sending) key; keep the older one 30 s
  for frames still on their way; then overwrite the older slot with a random key, so someone who kept only the
  old key stops seeing and hearing the call. LiveKit's ratchet is **not** used (it would ratchet a key the
  removed member also holds).
- How a device learns of a newer epoch: it looks every 20 s (`space.stale()` then `callKey(room)`), and at
  most every 5 s when someone's frames don't open (LiveKit's `EncryptionError` with that participant).
- Test vector (checked in `web/src/lib/calls/e2ee.test.ts`): `K_e` = bytes `00 01 … 1f`, space `meet:m1`,
  epoch 3, room `aird-meet-m1` → key string `BmYjxMMox224v54GSHurv9ifrZcVwxQIB83crGvGU0M`, key index 3,
  AES-GCM frame key (PBKDF2 output) `7433ff813f15a83fc2018427beaf285d`.

Android, to match (livekit-android): `BaseKeyProvider(ratchetSalt = "LKFrameEncryptionKey",
ratchetWindowSize = 0, enableSharedKey = true, failureTolerance = -1, keyRingSize = 16)`, then
`keyProvider.setSharedKey(b64u(callKey_e), epoch % 16)` and make that index the sending one
(`room.e2eeManager?.keyIndex = epoch % 16` or the SDK's equivalent). Check the vector above on the device.

## The server

`aird/plugins/calls/e2ee.py` is asked before anything happens, in `POST /api/chat/conversations/{cid}/call`
(before a call id is used, a token is minted or anyone rings) and in `POST /api/meet/{id}/token` (after the
access check, before the call is marked started or anyone is notified):

| Who asks | Answer |
|---|---|
| flag off, or plain space | as before (the gate reads nothing with the flag off) |
| end-to-end space, no `"e2ee": true` | `409 {"error": "e2ee_required", "detail": "This call is end-to-end encrypted, and this device doesn't have its key yet."}` |
| end-to-end space, old Android (`AirdAndroid` without `e2ee/1`) | `409 {"error": "This call is end-to-end encrypted; join from the browser", "detail": same, "reason": "e2ee_required", "e2e": "required-app-update"}`, even with `"e2ee": true` |
| end-to-end space, `"e2ee": true` | as before, plus `"e2ee": {"space": "chat:<cid>", "epoch": N}` (epoch left out if it can't be read) |
| flag on, the space's state can't be read | `503 {"error": "e2ee_unavailable"}`: a call never goes out plain by mistake |

The old Android app shows a server `error` string as it is, so it gets the sentence.

Recording and server-side processing: there is none to refuse. Aird runs no LiveKit egress, ingress or agents
(`deploy/livekit/livekit.yaml` is signalling/WebRTC only; `livekit_admin.py` only lists rooms and participants,
removes and deletes), and call tokens grant no `roomRecord`, `roomAdmin`, `recorder`, `agent` or `hidden`
rights. A test keeps it so (`test_aird_runs_no_egress_ingress_or_agents`,
`test_call_tokens_grant_no_recording_agent_or_admin_rights`). Background blur/images run in the browser before
encryption; the Krisp filter is gone. The server can still see who is in a call, when, for how long, and
LiveKit can see packet sizes and timing.

## Downgrade

A token answer without `e2ee` for a space this device knows is end-to-end is never joined: the call ends with
"This call should be end-to-end encrypted, but the server didn't set it up. Not joining." and a
`console.warn` naming the space or meeting.

- The flag comes from the app, as `/api/me` said at startup: chat installs `callE2EEHooksFor(e2eeFlag)` in its
  call context (`apps/chat/always/runtime.ts` `callsContext`), Meet passes `{flagOn: useMe()?.flags.e2ee}`. The
  bridge's default hooks (`callE2EEHooks`) fall back to the flag lib/e2ee was configured with. Flag off: false at
  once, nothing loaded.
- `expectsE2EE(space, {flagOn})` (lib/calls/e2ee.ts): true for a link's call key for the space. With the flag on
  it first waits, up to 5 s (`EXPECT_START_MS`), for lib/e2ee to start: right after the page loads (a call
  answered from its notification) it is still `disabled`, not configured or not started. Then true when lib/e2ee
  (state `on`) knows the space is `e2e` (known already: no look, since end-to-end never goes back; else one
  `refresh()` with 3 s to answer). False only when lib/e2ee started without keys on this device (`off`,
  `locked`, `pending`), when the 5 s ran out (logged: "end-to-end keys did not start in time"), or when the
  space's state can't be read (offline, not a member).
- Chat calls (`chat-calls.js` `refuseDowngrade`, start and answer) ask `expects('chat:<cid>')` and wait for it
  before making the Room.
- Meetings (`join.ts` `refuseDowngrade`): a valid `#ck=` in the address (whatever the flag), or, with the flag
  on, a sealed title (`meeting.e2e`) or `expects('meet:<id>', {flagOn})`. The Join notice is "Not joining this
  call" (`e2ee-downgrade`, no Try again).
- A plain call in a chat or meeting can take up to 5 s longer to join on a page whose keys never start (the
  flag on but lib/e2ee failing to load).
- A start in a chat has already rung people when the answer comes back plain, so the refusal sends `call_end`;
  an answer refused on this device doesn't.

## The web

- `web/src/lib/calls/e2ee.ts`: the rule, the key provider (a `BaseKeyProvider` subclass made at run time from
  the vendored LiveKit, since lib can't import it; it keeps its own ring, so LiveKit's start, `initAck` and
  reconnects post exactly these keys with the right sending index), the worker, epoch watching and retiring,
  link keys (`#ck=…&ce=…`), and `canJoinCall`. Member keys come from `import('@lib/e2ee')` once its state is
  `on` (it waits up to 8 s for the keys to start). `canJoinCall` derives a call key for a room no call has
  (`aird-probe`, zeroed at once) to prove the device holds the space's newest key, so a device that has keys
  but no grant for this chat says so before the second ask rings anyone. It loads only when a call is
  end-to-end.
- `web/src/lib/calls/hooks.ts`: `callE2EEHooksFor(flagOn)` / `callE2EEHooks` = `{canJoin, open, expects}`, lazy imports; given to the call engine's
  context by `lib/legacy/chat/calls.ts` (one import, one line). `legacy-calls.d.ts` adds `callE2EE` to the
  engine's context type; `types.ts` is what the engine and lib say to each other.
- The vendored worker: `aird/static/js/vendor/livekit-client.e2ee.worker.js` (livekit-client 2.23.0, unchanged
  but for a header line and no source-map line), loaded as `/static/js/vendor/livekit-client.e2ee.worker.js?v=2.23.0`
  (the static handler gives `?v=` files a year's immutable cache; the CSP already allows workers from `'self'`).
- `aird/static/js/chat-calls.js` (the call engine):
  - `postCallSession`: a call POST answered `409 e2ee_required` asks `canJoin(space)`; if this device can, it
    asks again with `"e2ee": true`, else the call ends at once with the reason (nobody was rung: no
    `call_end` is sent for a call that never had an id; an answer refused on this device sends no `call_end`
    either, so another device can still answer).
  - `joinSession`: with `session.e2ee`, opens encryption before `new Room` (`encryption: {keyProvider, worker}`,
    which also encrypts data packets), turns it on and waits for the worker before `connect()`; closes it when
    the call ends.
  - Remote media: anyone who publishes anything unencrypted (`publication.isEncrypted === false`) is never
    attached, everything of theirs is detached, and the call screen says so. Someone whose frames don't open
    gets "Can't decrypt" on their tile and in a note (it clears 12 s after the last error).
  - The call screen: a "🔒 End-to-end encrypted" pill in the header (tooltip "Only the people in this call can
    see and hear it. The server can't.", hover and focus states), a warning bar (`role="alert"`), tile badges
    "Not encrypted" / "Can't decrypt". `callSnapshot().e2ee` says whether the live call is end-to-end.
  - Refusal words (held 8 s on the call screen): no key "This call is end-to-end encrypted, and this device
    doesn't have its key yet."; browser "This call is end-to-end encrypted. This browser can't join it: use a
    current Chrome, Edge, Firefox or Safari."; old link "The call key in your link is out of date. Ask for a new
    link."; worker "Couldn't start end-to-end encryption for this call. Try again."; downgrade "This call should
    be end-to-end encrypted, but the server didn't set it up. Not joining."
- Meet (`web/src/apps/meet/data/join.ts`): on `409 e2ee_required` it reads a call key from `location.hash`
  (kept for the tab, for that meeting), asks `canJoin('meet:<id>')`, and either shows a Join notice
  (`e2ee-no-key`, `e2ee-browser`, `e2ee-old-link`, no Try again) or asks again with `"e2ee": true` and hands
  the engine `room: aird-meet-<id>` and `e2ee: {space: 'meet:<id>', epoch}`.
- "Copy link with call key" (`web/src/apps/meet/ui/call-link.tsx`, one line in `MeetDetail.tsx`): shown with the
  flag on, on a device with keys, for a meeting whose space is end-to-end and not over. It copies the meeting's
  link with `#ck=<key>&ce=<epoch>`; the tooltip and toast say to share it only in an end-to-end chat.

"Guests by link": Meet's `/meet/<name>` page is for signed-in people (outside guests keep the server's page and
must sign in, meetings-plan §6), and end-to-end meetings are always private (G). So a link with the call key is
for an invited person whose device has no keys for the meeting yet; their join works with the key from the
link (their own keys are tried first). The key in the fragment never reaches the server; it does stay in the
browser's address bar and history.

## Files

New: `aird/plugins/calls/e2ee.py`, `aird/static/js/vendor/livekit-client.e2ee.worker.js`,
`web/src/lib/calls/{e2ee.ts,hooks.ts,types.ts,legacy-calls.d.ts,e2ee.test.ts,e2ee.start.test.ts}`,
`web/src/apps/meet/ui/{call-link.tsx,call-link.test.ts}`, `tests/test_calls_e2ee.py`,
`tests/js/chat-calls-e2ee.test.js`.

Changed (mine): `aird/static/js/chat-calls.js` (style version 34, overlay version 19),
`aird/plugins/calls/handlers.py`, `web/src/apps/meet/data/join.ts`, `web/src/apps/meet/data/join.test.ts`.

Changed in others' files, kept to call joining:
- D: `web/src/lib/legacy/chat/calls.ts`: `initCalls({ callE2EE: callE2EEHooks, ...context })` and its import;
  `web/src/apps/chat/always/runtime.ts` `callsContext`: `callE2EE: callE2EEHooksFor(e2eeFlag)` and its import.
- G: `aird/plugins/meet/handlers.py` (`MeetTokenHandler`: the gate after `meet_join_allowed`, `e2ee` in the
  answer); `web/src/apps/meet/data/api.ts` (`meetingSession(id, push, e2ee)` sends `"e2ee": true` and reads
  `e2ee.epoch`); `web/src/apps/meet/ui/bits.tsx` (four Join notice entries);
  `web/src/apps/meet/i18n/en.json` (`join.e2ee*` incl. `join.e2eeDowngrade*`, `callLink.*`); `web/src/apps/meet/ui/MeetDetail.tsx` (the
  link button); `tests/test_meetings_e2ee.py` (the e2e meeting's join now sends `"e2ee": true`, as a device does).
- `docs/e2ee-format.md` §10 only.

## Deviations

- §10 said "the new key is set with LiveKit's ratchet. Key index = epoch mod 256": replaced by a set-and-retire
  rule with index epoch % 16 (LiveKit's ring is 16 on both platforms; its decrypt path reads the frame's index
  without wrapping, so an index past 15 would not decrypt, and its ratchet would derive keys the removed
  member could derive too).
- Not `ExternalE2EEKeyProvider`: its `setKey` can't take a key index. The provider is a `BaseKeyProvider` with
  the same options.
- `encryption` (not the deprecated `e2ee` option): data packets (reactions, raised hands, in-call messages on
  the `aird.call` topic) are encrypted too. An Android app that encrypts media but not data would miss them.
- Downgrade (a server that leaves `e2ee` out for an end-to-end space) is refused when the device knows better:
  see "Downgrade" above. A device that holds no keys and has no link with a call key can't tell, and joins
  plain; the 🔒 pill is the sign that a call is encrypted.
- Plain data packets from others are still accepted by LiveKit in an encrypted room.

## Try on real devices (not done here)

1. Two browsers in an end-to-end chat: call, see 🔒 on both, see and hear each other; LiveKit's dashboard (or
   a third, plain client) gets no usable media.
2. Remove someone from the group during a call: everyone moves to the new epoch within ~20 s; the removed
   person's view freezes within ~50 s.
3. Join a meeting from a link with the call key on a device without keys; then with an old link after a
   removal ("out of date").
4. Old Android app in an end-to-end chat and meeting: the sentence, no ring for anyone.
5. Safari (RTCRtpScriptTransform) and Firefox; a browser without either gets the "can't join" words.
6. Screen share, camera switch, reconnect (network drop) in an encrypted call: keys are posted again on reconnect.
7. New Android build with the rule above, against the test vector, then in a call with the web.

## Requests

- Lead/J: add a vendor step to `package.json`, e.g.
  `"vendor:livekit-e2ee": "cp node_modules/livekit-client/dist/livekit-client.e2ee.worker.js aird/static/js/vendor/livekit-client.e2ee.worker.js"`
  (and strip the `//# sourceMappingURL` line), and run it whenever `vendor:livekit` runs: the worker must be
  the same livekit-client version as the bundle. Deploy the worker file with the web build.
- Android: send `"e2ee": true` in `POST …/call` and `POST /api/meet/{id}/token` once the app encrypts calls,
  follow the key rule above (string key, PBKDF2, ring 16, index epoch % 16, no ratchet, retire after 30 s),
  encrypt data packets as the web does, and add `e2ee/1` to the User-Agent only then.
- D: the incoming-call popup could show 🔒 for an end-to-end chat (the engine's `callSnapshot().e2ee` is for
  the live call only).
- G: Meet's Join notice could link to "Copy link with call key" for organisers; the link button sits in
  `MeetDetail` actions now.
