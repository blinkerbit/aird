# Meetings and call limits: API contract

This is the contract between the server, the web app and the Android app, for
the rules in `docs/meetings-plan.md`. Times are ISO 8601 in UTC. Every field
that existed before keeps its meaning unless this page says otherwise, so older
clients keep working.

## Meeting kinds and states

`kind`:
- `now`: Meet now.
- `scheduled`: tied to a calendar event.
- `booking`: made by a booking page.

`state`, worked out by the server each time it answers:

| state | meaning |
|---|---|
| `in_call` | The link works and a call is running in it now |
| `upcoming` | Scheduled or booking, the link works, no call yet, and the start is still ahead |
| `ready` | The link works and no call is running |
| `past` | The link no longer works (expired, or the booking was cancelled) |

How long the link works:
- `now`: 24 hours after it was last used, or after it was made if nobody
  joined. A running call keeps it alive.
- `scheduled`: from when it's made until 6 hours after the event ends. A
  repeating event runs until 6 hours after its last occurrence. With
  `no_expiry: true` (a series with no end), it works for as long as the event
  exists.
- `booking`: until 6 hours after the booked end. If the booking is cancelled,
  it ends at once.

## Meeting object

`GET /api/meet`, `GET /api/meet/{id}`, `GET /api/meet/by-slug/{slug}`, and the
replies of create and update all return this object.

```json
{
  "id": "k2V…", "slug": "team-sync-dec19-x7", "organizer": "test", "title": "Team sync",
  "visibility": "public | private",
  "kind": "now | scheduled | booking",
  "state": "in_call | upcoming | ready | past",
  "live": true,
  "in_call": false, "people_in_call": 0,
  "created_at": "…", "expires_at": "…", "no_expiry": false, "ended_at": null,
  "starts_at": "… or null", "ends_at": "… or null",
  "last_used_at": "… or null",
  "calendar_event": true,
  "can_delete": true,
  "join_path": "/meet/team-sync-dec19-x7"
}
```

Field notes:
- `live` is true when the link works. It is the same as `state != "past"`.
- `can_delete` is true for the organiser.
- `calendar_event` is true when a calendar event holds this meeting's link.
- `expires_at` is always a string. With `no_expiry: true` it is far in the
  future.
- The detail endpoints also return `participants` and `conversation_id`, as
  before. Opening `GET /api/meet/by-slug/{slug}` puts the meeting in the
  person's list (and brings back a hidden one).
- Scheduled meetings made from Schedule are `private` unless `visibility` says
  otherwise. Meet now stays `public` by default.

`GET /api/meet` lists, newest first, the meetings the person:
- organises;
- is invited to (a private meeting's participants);
- has opened or joined.

Meetings the person removed from their list are left out. Other people's
public meetings no longer show for everyone.

## Endpoints

All `POST`, `PATCH` and `DELETE` calls need the XSRF header, as today.

### `POST /api/meet`: make a meeting

Meet now (as today):

```json
{ "title": "Team sync", "visibility": "public", "participants": [], "slug": null, "tag_ids": [] }
```

Scheduled from Meet or the app. The server makes the calendar event in the
organiser's calendar. The link goes in the event's meeting link and notes.
Guests are invited through the calendar when `notify` is true.

```json
{
  "title": "Design review", "visibility": "private", "participants": ["usera"],
  "schedule": {
    "starts_at": "2026-12-22T09:30:00Z", "ends_at": "2026-12-22T10:00:00Z",
    "time_zone": "Asia/Kolkata",
    "guests": ["usera", "someone@example.com"],
    "notify": true
  }
}
```

- `guests` can mix Aird usernames and email addresses.
- Guests who are Aird users also become the meeting's `participants` when it
  is private.
- Errors:
  - `400 {"error": "…"}` for bad times;
  - `424 {"error": "calendar_failed"}` when the calendar event couldn't be
    made. The meeting is not kept in that case. Check the `error` value, not
    only the status.

From the web calendar editor ("Add Aird Meet"), before the event is saved:

```json
{ "title": "Design review", "visibility": "public", "starts_at": "…", "ends_at": "…", "for_calendar": true }
```

This makes a `scheduled` meeting with no event tied to it yet. The editor puts
`join_path` into the event's meeting link and then calls `POST /api/meet/sync`.
Until then it expires 6 hours after `ends_at`.

### `POST /api/meet/sync`: line a meeting up with its calendar event

```json
{ "slug": "design-review-x7", "uid": "event uid, when known" }
```

- **Who may call it:** the organiser only. For anyone else it does nothing
  and answers `{"ok": true, "meeting": null}`.
- **With `uid`:** that event now holds the meeting.
- **What the server does:** it reads the event from the organiser's calendar.
  - If the event is gone, it deletes the meeting.
  - Otherwise it takes the event's times, including any repeats.
- **When it runs on its own:** every 10 minutes for every meeting tied to an
  event, which catches changes made in Outlook or on a phone.
- **Reply:** `{"ok": true, "meeting": {…} | null}`. `null` means the meeting
  was deleted.

### `PATCH /api/meet/{id}`: as today

Changes title, visibility, participants, slug and tags. The organiser only.
The times of a scheduled meeting change in its calendar event, not here.

### `DELETE /api/meet/{id}`: end the call for everyone

- The organiser only.
- Closes the running call. The link keeps working by the rules above. This
  used to end the meeting itself.
- Reply: `{"ok": true}`.

### `DELETE /api/meet/{id}/remove?notify=1`: delete the meeting

- The organiser only.
- Ends a running call and deletes the meeting's chat.
- For a `scheduled` meeting that isn't past, it also deletes the calendar
  event. `notify=1` (the default) sends the guests a cancellation; `notify=0`
  doesn't.
- A past meeting's event stays in the calendar as a record (`calendar:
  "none"`). So does a booking's: bookings are cancelled from the booking
  page.
- Reply: `{"ok": true, "calendar": "deleted | not_found | failed | none"}`.
  The meeting is deleted even when the calendar step fails.

Making, scheduling, deleting and clearing meetings, and ending a call for
everyone, are written to Admin → Audit log (`meeting_create`,
`meeting_schedule`, `meeting_delete`, `meeting_clear_past`,
`meeting_end_call`), with the link and title. Nothing in Meet shows that.

### `POST /api/meet/{id}/hide`: remove it from my list

- Anyone who can see the meeting.
- Opening it again (its link) brings it back.
- Reply: `{"ok": true}`.

### `POST /api/meet/clear-past`

- Deletes your own past meetings and hides other people's. Calendar events
  stay, as for any past meeting.
- Reply: `{"ok": true, "deleted": 2, "hidden": 1}`.

### `POST /api/meet/{id}/token`: join (as today)

- Refuses with `410 {"error": "Meeting expired"}` or `410 {"error": "Meeting
  ended"}` when the link no longer works. `403` means the person may not join
  (as before).
- Joining puts the meeting in the person's list (and brings back a hidden
  one).
- A cancelled booking no longer reopens when someone joins.
- The reply gains `limits`:

```json
{ "url": "…", "token": "…", "room": "aird-meet-…", "conversation_id": "…",
  "limits": { "max_call_s": 86400, "warn_before_s": 600, "alone_check_s": 3600, "alone_answer_s": 120 } }
```

`POST /api/chat/conversations/{cid}/call` (chat calls) returns the same
`limits`.

### `POST /api/calls/still-here`: "Are you still there?" → Stay

```json
{ "room": "aird-meet-…" }
```

- Starts the hour of being alone again.
- Only someone in that call can do it.
- Reply: `{"ok": true}`, or `404` when the call isn't running or the person
  isn't in it, or `503` when the call server can't be reached.

## Limits on every call

The server checks every running call once a minute. This covers meeting rooms
(`aird-meet-*`) and chat calls (`aird-call-*`).

- **24 hours at most.** At 23 h 50 min each person in the call gets the
  `call_limit` socket frame. At 24 h the server closes the call and sends
  `call_closed`. Starting it again makes a new call, which has a new 24 hours.
- **Alone.** The client shows "Are you still there?" after 1 hour as the only
  person in a call, with Stay and Leave. With no answer in 2 minutes, the
  client leaves. Stay calls `still-here`.
- **Server backstop.** The server closes a call that has had one person for 65
  minutes since the last Stay or since that person was left alone.

Socket frames, on the `/ws/chat` socket, to each person in the call:

```json
{ "type": "call_limit", "room": "aird-meet-…", "reason": "max_length", "ends_at": "…" }
{ "type": "call_closed", "room": "aird-meet-…", "reason": "max_length | alone | ended | deleted" }
```

- `ended` means the organiser ended the call for everyone.
- `deleted` means the meeting was deleted.
- LiveKit also disconnects everyone, with `ROOM_DELETED`. A client that gets
  `call_closed` for its room shows why and does not try to reconnect.

When something changes, the meeting list is told through the existing collab
"meet changed" event:
- a call starts or ends;
- a meeting is deleted or synced.
