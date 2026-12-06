# Chat UI

Primary surfaces: `aird/templates/chat.html`, `aird/static/css/chat.css`, `aird/static/js/pages/chat.js` (+ `chat-*.js`).

## Layout notes

- Thread/grid columns use `minmax(0, …)` and panels clamp with `min-width: 0` / `overflow-x: hidden` so long message content does not force horizontal page scroll.
- Message hover/action menus open **upward** and raise `z-index` on the hovered/`is-menu` row (and parent run) so the toolbar is not covered by the next bubble.

## Thread cache (desktop web)

- Switching conversations paints from an **in-tab** cache immediately (no full blank reload when that chat was opened earlier in the session).
- After paint, the client syncs with `after_id` for new messages and uses `index=1` + `ids=` to detect and fill holes, then updates the cache/DOM if anything was missing.
- Cache is per browser tab (memory), not durable across full reloads. Enhanced Secure Chat remains separate (`sessionStorage`, live-only).

## Enhanced Secure Chat (PWA notes)

- Both people must stay online; invites are live-only.
- Accept/start publishes this device’s encryption public key first so signatures verify (PWA / new profile used to keep a mismatched unpublished key).
- Key-verify failures clear a stale identity pin and show an alert with restore/reopen guidance.
- After the host joins, the invite is re-pushed with `epk`+`sig` for peers who opened from a push notification.
