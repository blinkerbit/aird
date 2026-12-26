# Voice and video calls (LiveKit integration)

Calls are an **Aird plugin**, not media inside the Python process. Aird checks chat membership, mints a short-lived LiveKit JWT, and signals ring/accept/hangup on `/ws/chat`. Audio and video go **directly** between browsers and your LiveKit server.

## External services (required)

Run these **beside** `aird.service`, not inside it:

| Service | Role |
|---------|------|
| **LiveKit Server** | SFU — forwards Opus/simulcast without decoding in Aird |
| **TURN** (e.g. coturn) | Relay when mobile networks block UDP; configure in LiveKit |

### Environment (systemd / `.env`)

```bash
LIVEKIT_URL=wss://aird.example.com/livekit
LIVEKIT_API_KEY=aird-lk
LIVEKIT_API_SECRET=<same secret as deploy/livekit/secrets.env>
```

Also enable in Admin → **Voice & video calls**, assign the plugin under **Plugins**, and keep **Direct messages** on.

### Firewall

| Port | Proto | Role |
|------|-------|------|
| **8899** | TCP | Signalling (WebSocket). Usually reached through the site's proxy at `/livekit`. |
| **8900** | TCP | WebRTC ICE/TCP fallback |
| **8901** | **UDP** | WebRTC media (single UDP mux) |

8899 alone is enough to connect to the room API; **audio/video needs 8900 + 8901**. UDP is not HTTP — expose raw UDP 8901 to the machine (no TLS hostname on UDP).

## Quick start

```bash
cd deploy/livekit
cp secrets.env.example secrets.env       # then set LIVEKIT_KEYS
cp livekit.example.yaml livekit.yaml     # then set node_ip to the public IPv4
docker compose up -d
```

Config: `deploy/livekit/livekit.yaml` (ports 8899 / 8900 / 8901). Container uses `network_mode: host` so those ports bind on the VM directly.

Restart Aird after setting env vars:

```bash
sudo systemctl restart aird.service
```

## Frontend bundle

The chat UI loads `livekit-client` from a vendored bundle:

```bash
cd /home/vis/aird
npm install
npm run vendor:livekit
npm run vendor:krisp
npm run vendor:processors
npm run vendor:mediapipe
curl -fsSL -o aird/static/js/vendor/mediapipe/selfie_segmenter.tflite \
  https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite
```

Commit the files under `aird/static/js/vendor/` after building, or run the scripts on deploy. The selfie model is not inside the MediaPipe npm package.

## API

- `POST /api/chat/conversations/{id}/call`  
  Body: `{ "mode": "audio" | "video", "invite": true }`  
  - `invite: true` (default) — ring other members (`call_invite` on WS + optional push).  
  - `invite: false` — join an existing room (token only).

## WebSocket signals

| Type | Direction |
|------|-----------|
| `call_invite` | Server → members (after start with invite) |
| `call_accept` | Client → hub → others |
| `call_decline` | Client → hub |
| `call_end` | Client → hub → other devices (see below) |
| `call_mode` | Client → hub → others (`audio` or `video`) |

Chat and Meet tokens use the account's display name for LiveKit's participant `name`, falling back to the login username. The participant `identity` still contains the username and session suffix. Incoming call invites (socket, ring replay and push) carry the same display label in `from_display_name`; `from` (or push `sender`) remains the login username. Clients that don't receive the new field can still use the username or their cached chat member label.

In a direct chat, `call_end` still ends the call for both people. In a group chat the caller can cancel a still-ringing invitation for everyone; once someone has answered, `call_end` is echoed only to the leaving person's devices. The other people stay in the LiveKit room and learn that the person left from LiveKit's participant-disconnected event. The existing alone/room lifecycle handles the remaining participant(s).

Android and other clients keep sending the same `call_end` signal with `conversation_id` and `call_id`; there is no new signal or client upgrade required for this server-side distinction. For a legacy signal without a call id, the server cancels a group invitation globally only if it can identify one unambiguous unanswered invitation from that caller.

In-call reactions and raise-hand go over the LiveKit data channel (`topic: aird.call`), not this socket.

## What the web call includes

- Microphone and camera, including mute, and switching a live call between voice and video.
- Screen share on its own tile, with system audio when the browser allows it.
- Microphone, speaker, and camera selection. A device unplug refreshes the lists.
- Browser echo cancellation, noise suppression, and auto gain. Opus RED and DTX are requested.
- Noise suppression is the browser's own. Krisp was removed: its licence check only passes on LiveKit Cloud, so on this server it never ran, and loading it could freeze the page.
- The camera is sent as VP8 with simulcast; H.264 only where a browser cannot send VP8. With H.264 first, a phone that could not take it made the server switch codecs a few seconds in, and the picture stalled. No backup codec is published. VP9 and AV1 use SVC (`L3T3_KEY`). `adaptiveStream` and `dynacast` pick the layer.
- A paused stream keeps its last frame with the "Video paused" badge; a tile only goes back to the avatar when the camera is off, unpublished, or the person leaves.
- Picture presets: Auto, Saver, Clear, Sharp, Sharper. Those cap the camera. They do not rewrite sender encodings underneath LiveKit. Sharper is 1080p. Auto on a desktop can use 1080p; a phone stays at 540p and a slow link stays lower.
- Background blur and virtual backgrounds on the camera only (not the screen share). Choices are None, Blur, Slate, Sand, Forest, or your own image. MediaPipe and the segmentation model are served from this site. The browser needs WebGL2, `OffscreenCanvas`, and `VideoFrame`. If it does not, the camera stays unchanged and the menu says so. The effect runs on the page's thread, so it works on 720p frames, rests between them, and turns itself off (with a note) on a device that cannot keep up.
- A grid for more than one person. Click a remote tile to pin it. A shared screen takes the main cell.
- 16:9 self-view, mirrored. Remote video can fit or fill the tile.
- Each person has their own name. A dot shows connection quality. "Video paused" shows when the server pauses a stream. "Reconnecting…" shows during ICE or signal recovery.
- A Sound button when the browser blocks audio or video playback.
- Raise hand, and reactions (👍 👏 😂 ❤️ 🎉).
- Local camera preview while a video call is ringing. The same tracks are published into the room, so the camera is not opened twice.
- The caller's microphone stays closed while the call rings and opens when someone answers (permission is still asked up front). An open call microphone makes Windows turn other sounds down by 80% by default, which made the ring go quiet after the first one. Muting while it rings keeps it muted. The ring restarts itself if anything pauses it, and falls back to a Web Audio tone if the sound cannot play.
- A REC label if LiveKit reports the room as recording.
- Meet uses this same client.

Tokens last 6 hours so a reconnect still works. They grant publish, subscribe, data, and the sources camera, microphone, screen share, and screen-share audio.

## What is not included

- **Call media end-to-end encryption.** Chat message text stays end-to-end encrypted in the browser. A call is only encrypted in transit to this LiveKit server (DTLS-SRTP). The server can forward the audio and video. Call media is not tied to the chat keys.
- **Server recording.** Not offered. Nothing records a call. The REC label only listens for `room.isRecording`.
- **RTMP ingress, SIP, agents, and live transcription.** Not running. `deploy/livekit/livekit.yaml` is signaling and WebRTC only. Ingress and SIP would be extra processes on this server. An agent or transcription worker would also run here, and would send audio to a third party only if that worker were pointed at an outside model. None of that is deployed, so call media is not sent out for it.
- **Moderation.** Tokens do not grant `roomAdmin`, so a participant cannot kick or mute another person.
- **LiveKit chat and RPC.** Aird chat is the message channel. In-call reactions use the data channel instead.

## Security notes

- Tokens expire in 6 hours (reconnect needs a token that is still valid).
- Room names are `aird-call-{callId}` (sanitized).
- CSP, when calls are enabled: `connect-src` includes the LiveKit origin and `https://integrations.livekit.io`. `worker-src` and `script-src` include `blob:` for the Krisp worker and audio worklet. `script-src` includes `'wasm-unsafe-eval'` so the background model can compile.
- Chat page sets `Permissions-Policy: camera=(self), microphone=(self)` when calls are on.
