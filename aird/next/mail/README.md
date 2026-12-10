# aird.next.mail — the server side of the new Mail section

Branch `next/mail-server` (cut from `671f225`; `aird-next` 6355ac2 merged in),
owner `mail-server`. Also in this branch: `aird/net/safe_fetch.py` (SSRF-safe
fetcher) and a fix in `aird/mail/stalwart.py`. Everything is behind flags that
are off by default (`mail_gateway`, `mail_live`, `image_proxy`, `next_timers`)
and the `mail` plugin.

## Hooks

| Hook | What |
|---|---|
| `routes()` | the 12 routes below (the registry adds them after the existing ones) |
| `ensure_schema(conn)` | `mail_*` tables; idempotent |
| `live_areas()` | area `mail`: topics `mail:<accountId>`; a person may subscribe to accounts they can reach (own or shared); flag `mail_live`, plugin `mail` |
| `jobs()` | `mail.live_bridge`: every 30 s, flag `mail_live`, `uses_stalwart` |
| `timer_handlers()` | `mail.snooze`, `mail.follow_up`, `mail.send_later`, run by the foundation's timer queue |
| `timer_validators()` | payload checks for the same kinds, so people can schedule them with `POST /api/timers` |
| `health(conn)` | the admin page's Mail block (`MailHealth`) |

| Route | Flag | What |
|---|---|---|
| `GET/POST /api/mail/jmap` | mail_gateway | JMAP as the person: session rewrite (`urn:aird:gateway` limits, fixed paths, no eventSource/websocket), method/argument allowlist, blob ownership, limits, per-person rate |
| `POST /api/mail/upload/<account>/` | mail_gateway | streamed upload |
| `GET /api/mail/download/<account>/<blob>/<name>` | mail_gateway | streamed download, always `attachment` + `octet-stream` + `nosniff` |
| `POST /api/mail/act` | mail_live | notification buttons (Archive / Mark read) on the foundation's push tokens (`PushActionHandler`): session cookie, no XSRF; 204, or 410 `token_spent` |
| `POST /api/mail/img/sign` | image_proxy | remote image URLs → signed same-origin proxy paths |
| `GET /api/mail/img/<token>.<mac>` | image_proxy | the proxy: safe fetch, raster types only, 10 MB, sandboxed CSP |
| `POST /api/mail/unsubscribe` | mail_gateway | RFC 8058 one-click, only when DKIM (topmost Authentication-Results) covers both headers; else what to do by hand |
| `POST /api/mail/links/check` | mail_gateway | where a link really goes (HEAD, GET fallback, ≤10 redirects) |
| `POST /api/mail/files/attach` | mail_gateway | a file from Files → blob (feature `file_download`, `file.download` check, confinement, `maxSizeUpload`) |
| `POST /api/mail/files/save` | mail_gateway | blob → Files via `finalize_upload_to_disk` (modify rights, `file_upload`, `file.write`, destination rules, quota, audit) |
| `GET /api/mail/health` | admin only | `MailHealth`; works with the mail flags off |
| `POST /api/mail/health/repair` | admin only | new service password for a flagged person, flag cleared |

Errors are `ApiError` (and `GatewayError` problem+json on the gateway). Success
bodies follow the `Mail*` definitions in `aird/next/contracts/wire.schema.json`;
the tests check every 2xx reply against them.

Notifications (new mail, calendar alerts, snooze and follow-up reminders) go
through `aird.next.live.notify(..., push=...)`: one id for the in-tab `Notify`
and the `PushPayloadV2` push. Quiet hours (`notify.quiet_hours`) or push turned
off (`mail.notifications`) send `push=False`, never skip the call. The
foundation's `core/wiring.py` maps those settings onto the bridge's keys
(`mail`, `push`, `inboxOnly`, `mutedAccounts`, `mutedMailboxes`,
`calendarAlerts`, `quietHours`).

## Still open

Already done by the foundation: the `/ws/chat` transport, the bridge's sources
(`core/wiring.py`: everyone the Mail plugin is on for, and the settings above), the
timer queue running the handlers and validators, and jobs honouring
`uses_stalwart`. Left:

1. **Admin health view (foundation).** Show `aird.next.mail.health()` (shape `MailHealth`) on the admin page: flags, Stalwart URL and staging guard, gateway counters (per worker), the live bridge snapshot, flagged credentials with a Repair button (`POST /api/mail/health/repair`), and the last 50 events. It never contains a secret, and it works with the mail flags off.
2. **Web routes the notifications open (web app).** `/mail?account=<id>&email=<id>` and `/calendar?account=<id>&event=<id>`.
3. **Contract (foundation).**
   - `PushActionHandler` answers 410 with `{"error": "gone", ...}`, but `ApiErrorCode` has no `gone`. The mail tests skip the `ApiError` check for that one reply until the enum has it (or the code changes).
   - `argumentGuards["SieveScript/set"]` should also name `onSuccessDeactivateScript`. Deactivating the active script switches the mail rules off too (day-one (c)), so the gateway refuses it unless it is absent or false.
   - `MailActDone` is no longer used: `/api/mail/act` answers 204.

## Configuration

- `AIRD_STALWART_URL`, plus `AIRD_STALWART_TOKEN` (admin, Bearer): creates each person's hidden "Aird" service password.
  - **Staging gap:** `~/.config/aird-next/staging/admin.env` has only Basic admin credentials, so a staging Aird cannot create passwords yet.
  - The staging kit could create an admin API key and export it as `AIRD_STALWART_TOKEN`. The opt-in staging tests avoid the problem by storing the test principals' passwords directly.
- `AIRD_MAIL_SECRET` (at least 16 characters; falls back to `AIRD_JWT_SECRET`): signs image proxy URLs; Aird's mail store also needs it to keep service passwords. Notification buttons use the foundation's tokens, not this secret.
- `AIRD_STAGING=1`: Stalwart only on 127.0.0.1:28000–28999 (`aird.next.core.staging`).

## Day-one findings (staging Stalwart 1.2.2, same image as production)

**(a) Credential scope.**
- App passwords take three permission forms: `{"@type":"Inherit"}`, `Replace` and `Disable` with a list of names.
- A `Disable` password without the self-service permissions cannot reach any of the following (all answer forbidden): `x:AppPassword`, `x:ApiKey`, `x:Passkey`, `x:OAuthGrant`, `x:AccountPassword`, `x:PublicKey`, `x:AccountSettings/set` and push subscriptions.
- The disabled permission names: `sysAccountPassword*`, `sysAppPassword*`, `sysApiKey*`, `sysPasskey*`, `sysOAuthGrant*`, `sysPublicKey*`, `sysAccountSettingsUpdate`, `jmapPushSubscription*`.
- Mail, calendar, contacts and `x:MailRule` all still work, as do IMAP and CalDAV.
- SMTP submission with such a password is **unverified**: staging has no submission listener (28587 resets the connection, and 28025 offers no AUTH).
- Because of that, only the gateway's credentials ask for the restricted form. `create_app_password` keeps `Inherit`, so production password creation is unchanged on merge.
- `creds.recreate_restricted(conn, username)` would swap the existing production passwords for restricted ones. It needs the live admin token and the user's OK, and it was not run. Verify SMTP first.

**(b) Settings objects.** The person's own credential reaches all of these; they are account-level and advertised through `urn:stalwart:jmap`:
- `x:MailRule`:
  - Shape: `{name, isEnabled, position, conditions{matchAll, matchAny, matchNone}, actions{addKeywords, removeKeywords, clearKeywords, setImportance, redirect, reply, copyTo, moveTo, discard, reject, stopProcessing}}`.
  - Create needs a name and non-empty actions.
- `x:BlockedSender` and `x:SafeSender` (`{address}`): create and destroy only; update is forbidden.
- `x:MaskedEmail`: create `{}` makes a random address.
- `x:CalendarSettings`: a singleton, `{workingHours{enable, timeZone, slots}}`.
- None of them has `/changes`.

**(c) Sieve.**
- MailRules compile into a server script called `managed`. Creating a rule activates `managed` and deactivates any client script.
- Activating a client script deactivates `managed`.
- Destroying the last rule deactivates `managed`.
- `SieveScript/set` with only `onSuccessDeactivateScript: true` deactivates `managed` as well.
- Only one script is active per account, so the two switch each other off. The gateway refuses `onSuccessActivateScript` in any form and `onSuccessDeactivateScript` unless it is absent or false; rules go through `x:MailRule`.

**(d) Methods.** Stalwart 1.2.2 answers `unknownMethod` for `SieveScript/changes`, `x:MailRule/changes`, `x:BlockedSender/changes`, `x:SafeSender/changes` and `x:MaskedEmail/changes`; allowlist v2 drops them. `Principal/query` is `forbidden` by configuration ("directory queries disabled").

**Other facts:**
- Session limits: upload 50 000 000, 4 concurrent uploads, request 10 000 000, 4 concurrent requests, 16 calls, 500 objects per get or set.
- **FUTURERELEASE holds at most 7 days**, even though the session says `maxDelayedSend` is 2 592 000 (30 days). Anything later is refused with `forbiddenMailFrom` "Requested release time exceeds maximum of …".
  - `mail.send_later` therefore holds at most 7 days (`timers.MAX_HOLD_S`), reads such a refusal, remembers the real limit and defers instead of failing.
  - The client should hand Stalwart only delays up to 7 days and use the timer beyond that.
- Event stream (`/jmap/eventsource/?types=*&closeafter=no&ping=60`):
  - It sends `event: state` carrying StateChange; new mail includes `EmailDelivery`. The state string is shared across types per account.
  - It also sends `event: calendarAlert` and `event: ping` (`{"interval":N}`).
- Session URLs use Stalwart's public hostname, not the address Aird reaches it on, so the gateway uses fixed paths.
- Mail from outside to staging's port 28025 lands in **Junk** (spam filter, `$junk`), and Junk never notifies. Local mail sent through JMAP submission reaches the Inbox.

## Tests

- `scripts/pytest-next.sh tests/next/mail tests/next/net`: everything passes. The 4 skips are the opt-in staging checks.
- `AIRD_NEXT_STAGING_MAIL=1 scripts/pytest-next.sh tests/next/mail/test_staging.py -n 0`: runs the gateway, live bridge (including the Mark read button), timers, safe fetcher and image proxy against `aird-staging-stalwart`. It uses the `mailserver.test` principals from `~/.config/aird-next/staging/mailserver.json`, makes only valid sign-ins, and removes what it creates.
