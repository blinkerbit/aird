# Meetings and call limits: brief for the Android app

The server and web app now follow new meeting rules (`docs/meetings-plan.md`).
The exact API is in `docs/meetings-api.md`, which wins where this brief is
shorter. This brief says what the Android app has to change, in the order to
build it, and how to check each part against a test server.

Everything is live from 2026-12-19. Older app builds keep
working, apart from the three changes in "What changed under you".

## What changed under you

Fix these three first. They change what an existing button or list does.

1. **`DELETE /api/meet/{id}` no longer ends the meeting.** It now means "End
   call for everyone": the call closes and the link keeps working. If the app
   has an "End meeting" button that calls it, relabel it **End call for
   everyone**. To delete a meeting, use `DELETE /api/meet/{id}/remove`
   (below).
2. **`GET /api/meet` lists fewer meetings.** It lists only meetings the person
   organises, is invited to, or has opened or joined, minus the ones they
   removed from their list. Other people's public meetings no longer show for
   everyone. Don't hide or filter anything yourself.
3. **Dead links stay dead.** `POST /api/meet/{id}/token` answers `410` with
   `{"error": "Meeting expired"}` or `{"error": "Meeting ended"}`. Joining an
   ended meeting used to reopen it; it no longer does. Show the message and
   don't retry. `403` still means "not allowed".

## 1. The meeting object: new fields

Every meeting from `GET /api/meet`, `GET /api/meet/{id}`,
`GET /api/meet/by-slug/{slug}`, create and update now also has:

| field | type | use |
|---|---|---|
| `kind` | `now`, `scheduled` or `booking` | icon and wording |
| `state` | `in_call`, `upcoming`, `ready` or `past` | which section it goes in |
| `in_call` | bool | a call is running now |
| `people_in_call` | int | "3 in the call" (0 when no call) |
| `no_expiry` | bool | a repeating event with no end: show no expiry |
| `last_used_at` | time or null | |
| `calendar_event` | bool | a calendar event holds this link |
| `can_delete` | bool | the person is the organiser: show Delete |

The old fields keep their meaning: `live` is `state != "past"`. `expires_at`
is always a string; when `no_expiry` is true it is far in the future
(`9999-12-31…`), so don't print it. `starts_at` and `ends_at` are set for
`scheduled` and `booking`.

Parse unknown `kind` or `state` values as `ready`, so a later server change
doesn't break the app.

## 2. The meetings list

Group the list into these sections, in this order, and hide empty ones:

1. **In a call now** (`state == "in_call"`): show `people_in_call` and a
   **Join** button.
2. **Upcoming** (`upcoming`): sort by `starts_at`, soonest first. Show the
   date and time.
3. **Ready** (`ready`): Meet now links and scheduled meetings that have
   started.
4. **Past** (`past`): newest first. Greyed out, with no Join button. Put a
   **Clear past meetings** action on this section's header.

Refresh the list when the existing collab "meet changed" event arrives. It now
also fires when a call starts or ends, and when a meeting is deleted or its
calendar event changes.

How long a link works, for any "Expires …" text:
- `now`: 24 hours after it was last used. A running call keeps it alive. Show
  "Works until it's unused for a day".
- `scheduled`: until 6 hours after the event (or the series' last occurrence)
  ends. With `no_expiry`: no end.
- `booking`: until 6 hours after the booked end.

## 3. Delete, remove from list, clear past

Every action needs visible feedback: pressed state, a spinner while it runs,
and a short confirmation or error afterwards.

**Organiser (`can_delete: true`): Delete.**
- Ask first. For a `scheduled` meeting that isn't past, also ask "Tell the
  guests?" (Yes / No).
- Call `DELETE /api/meet/{id}/remove?notify=1` (or `notify=0`).
- The reply is `{"ok": true, "calendar": "deleted | not_found | failed | none"}`:
  - `deleted`, `not_found` and `none`: "Meeting deleted".
  - `failed`: "Meeting deleted. Its calendar event couldn't be removed; delete
    it in Calendar."
- A running call ends for everyone, and the meeting's chat is deleted.
- A past meeting's calendar event is kept as a record.

**Everyone else: Remove from my list.**
- Call `POST /api/meet/{id}/hide`. Reply `{"ok": true}`.
- Opening the meeting's link again brings it back. That happens on the server;
  the app does nothing.

**Clear past meetings.**
- Ask first: "Delete your past meetings and remove other people's from your
  list?"
- Call `POST /api/meet/clear-past`. Reply `{"ok": true, "deleted": 2, "hidden": 1}`.
- Show "Cleared 3 past meetings".

**End call for everyone** (organiser, when `in_call`): `DELETE /api/meet/{id}`.
Reply `{"ok": true}`. The meeting stays.

## 4. Scheduling a meeting

Add a **Schedule** action next to **Meet now**. It's a form with:
- title;
- date, start and end (the end must be after the start);
- time zone (default: the phone's);
- guests: Aird usernames (from the people picker) and email addresses;
- "Send invitations" (on by default).

Then call `POST /api/meet`:

```json
{
  "title": "Design review",
  "schedule": {
    "starts_at": "2026-12-22T09:30:00Z", "ends_at": "2026-12-22T10:00:00Z",
    "time_zone": "Asia/Kolkata",
    "guests": ["usera", "someone@example.com"],
    "notify": true
  }
}
```

- The server puts the event in the organiser's Aird calendar, with the join
  link as its meeting link, and invites the guests when `notify` is true.
- Send times in UTC.
- The meeting is `private` unless you send `visibility`. Aird users among the
  guests become its participants.
- Errors:
  - `400 {"error": "…"}`: show the message.
  - `424 {"error": "calendar_failed"}`: "Couldn't add it to your calendar.
    Nothing was made. Try again." The server kept nothing. Match on the
    `error` value.

To change a scheduled meeting's time, change its calendar event, in the app's
Calendar or anywhere else. The server follows the event within 10 minutes. If
the event is deleted, the meeting is deleted. `PATCH /api/meet/{id}` doesn't
change times.

If the app's own calendar editor can add a meeting link to an event, follow the
web's "Add Aird Meet":
1. Call `POST /api/meet` with
   `{"title": …, "starts_at": …, "ends_at": …, "for_calendar": true}`.
2. Put the site's address (for example `https://aird.example.com`) + `join_path` into the event's meeting link.
3. Save the event.
4. Call `POST /api/meet/sync` with `{"slug": …, "uid": "<the event's uid>"}`.

## 5. In a call: the limits

Every call has these limits, meetings and chat calls alike. The token reply
(`POST /api/meet/{id}/token`) and the chat call reply
(`POST /api/chat/conversations/{cid}/call`) carry them:

```json
"limits": { "max_call_s": 86400, "warn_before_s": 600, "alone_check_s": 3600, "alone_answer_s": 120 }
```

Use these values, falling back to the ones shown when they're missing. Keep the
`room` from the same reply; the frames and `still-here` name the room.

If the app shows calls in the web call screen (the WebView's `chat-calls.js`),
all of this is already done; check it as in "How to test". If the app has its
own call screen, build the following.

**Are you still there?**
- Start a timer when the person becomes the only one in the call: on join with
  nobody else there, or when the last other person leaves. Cancel it when
  someone joins.
- When `alone_check_s` (1 hour) passes, show a dialog over the call: **"Are
  you still there?"** "You're the only one in this call. You'll leave in 2:00
  unless you stay." Count it down every second.
- Buttons:
  - **Stay**: call `POST /api/calls/still-here` with `{"room": "<room>"}`,
    close the dialog and start the hour again. Ignore errors.
  - **Leave**: hang up as usual.
- No answer in `alone_answer_s` (2 minutes): hang up. Then show "You left the
  call: you'd been the only one in it for an hour."
- If the app is in the background or the screen is off, post a high-priority
  notification with the same text and a Stay action that does the same as the
  button.
- The server closes the call after 65 minutes alone anyway, in case the phone
  is asleep.

**`call_limit` frame** (on the chat socket, ten minutes before 24 hours):

```json
{ "type": "call_limit", "room": "aird-meet-…", "reason": "max_length", "ends_at": "2026-12-20T10:00:00+00:00" }
```

If `room` is the call on screen, show a banner until the call ends: "This call
ends at 15:30: calls last 24 hours at most. Start it again to keep talking."
Show the time in local time.

**`call_closed` frame:**

```json
{ "type": "call_closed", "room": "aird-meet-…", "reason": "max_length | alone | ended | deleted" }
```

If `room` is the call on screen, or the call that just dropped, end it and
show:

| reason | text |
|---|---|
| `max_length` | The call reached its 24-hour limit. Start it again to keep talking. |
| `alone` | The call ended: nobody else was in it for over an hour. |
| `ended` | The call was ended for everyone. |
| `deleted` | The meeting was deleted. |
| anything else | Call ended |

LiveKit also disconnects the room (`DisconnectReason.ROOM_DELETED`). The frame
and the disconnect can arrive in either order, so:
- remember the room for about 5 seconds after any disconnect;
- when a `call_closed` for it arrives in that time, replace "Call ended" with
  the reason's text;
- never reconnect after `ROOM_DELETED` or a `call_closed`.

The person can join again at once; that starts a new call with a new 24 hours.

## How to test (against a test server)

Use the `test` account and a second test account. Don't call or invite real
people.

1. **List.** Make a Meet now meeting.
   - It shows under Ready with `kind: now`.
   - Join it: it moves to In a call now with `people_in_call: 1`, within a
     minute on other devices.
   - Leave: it goes back to Ready.
2. **End for everyone.** Two devices in a call; the organiser taps End call
   for everyone.
   - Both see "The call was ended for everyone."
   - The meeting is still listed and can be joined again.
3. **Delete and hide.**
   - The organiser deletes a meeting, and it disappears for everyone.
   - The other account removes one from its list, then opens its link: it
     comes back.
   - Clear past meetings reports the right counts.
4. **Schedule.** Schedule a meeting 1 hour ahead with the second account as a
   guest.
   - It's Upcoming.
   - The event is in Calendar with the link.
   - The guest sees the meeting in their list.
   - Move the event in Calendar: within 10 minutes the meeting shows the new
     time.
   - Delete the event: within 10 minutes the meeting is gone.
5. **Dead links.** Delete a meeting, then open its old link: "not found" or
   "not allowed". An expired one: "Meeting expired".
6. **Alone.** To test without waiting an hour, read `limits` from the token
   reply into a debug override (for example `alone_check_s = 60`) in a debug
   build only.
   - Check the dialog and its countdown.
   - Stay keeps you in.
   - No answer leaves.
   - With the screen off, the notification appears.
   - The server's 65-minute close and the 24-hour limit can't be shortened from
     the app. Check them by reading the handlers for `call_closed`.

The server-side tests for all of this are `tests/test_meetings_rules.py` and
`tests/test_call_limits.py`. The web call screen's are
`tests/js/chat-calls-limits.test.js`.
