# Notifications, list changes and Blinks: the API

This is the contract for the web app and the Android app. The plan is in
`docs/blinks-notifications-lists-plan.md`.

- Every call needs a signed-in person.
- POST bodies are JSON and need the `X-XSRFToken` header, like the other
  `/api/next/*` calls.
- Times are milliseconds since 1970 (UTC).
- Errors are `{"error": "<code>"}`.

## Live updates

Everything here reaches open tabs as a `live_state` frame on the topic
`notifications`, which has no scope:

```
{"type":"live_state","topic":"notifications","accountId":"me",
 "changed":{"Notification":"<state>"}}   // your notifications or their unread count changed
{"type":"live_state","topic":"notifications","accountId":"me",
 "changed":{"ListUnread":"<state>"}}     // your unseen list changes changed
```

The frames carry no data. A client that gets one fetches again: debounce it by
about 500 ms. The state strings are opaque.

The existing `lists` topic is unchanged: an open list still gets its
`ListItem` frames.

## Notifications

### `GET /api/next/notifications?filter=all&before=<cursor>&limit=50`

- `filter` is one of `all` (the default), `mentions`, `lists`, `meetings` or
  `calendar`. `meetings` covers meetings and calls; `calendar` covers calendar
  and bookings.
- `before` is a cursor, or nothing for the newest page.

The reply:

```
{"items":[Notification…],"unread":3,"next":"<cursor>"|null}
```

A `Notification`:

```
{
  "id": "n_9f…",
  "kind": "list.changes",
  "group": "list:abc123",          // updates to one thing share a group
  "actors": [{"username":"asha","name":"Asha Rao"}],   // newest first, up to 5
  "actorCount": 2,                 // every person in the group, can be more than 5
  "count": 7,                      // updates merged into this item
  "title": "Groceries",
  "body": "Asha checked Milk and Eggs and added Bread",
  "url": "/lists?id=abc123",       // always a path on this site
  "createdAt": 1766130000000,
  "updatedAt": 1766130600000,
  "readAt": null
}
```

The kinds, and the settings group each belongs to:

| kind | group setting | made when |
|---|---|---|
| `list.changes` | `lists` | other people changed a list you're in (after a pause, see Lists) |
| `list.reminder` | `lists` | an item's reminder is due |
| `list.shared` | `lists` | someone shared a list with you |
| `mention` | `mentions` | someone @mentioned you in a chat |
| `call.missed` | `calls` | a call to you rang out or was cancelled before you answered |
| `meet.invite` | `meetings` | someone scheduled a meeting with you in it |
| `meet.started` | `meetings` | a meeting you're in started |
| `booking` | `calendar` | someone booked, moved or cancelled time with you, or asked to |
| `share` | `shares` | someone shared files with you |
| `poll.votes` | `polls` | people voted in your poll |
| `poll.shared` | `polls` | someone shared a poll with you |

- Clients must show an unknown kind with a bell icon and its title and body.
- While an item is unread, new updates to its group merge into it: its count,
  actors, body and `updatedAt` change, and it moves to the top. Once read, the
  next update starts a new item.
- Items are kept 30 days, and at most 500 per person.
- Groups can have parts: `list:abc:shared` or `list:abc:remind:<itemId>`.
  Reading or muting `list:abc` covers its parts.

### `GET /api/next/notifications/unread`

The reply is `{"unread": 3}`.

### `POST /api/next/notifications/read`

The body is `{"ids":["n_…"]}`, `{"group":"list:abc123"}` or `{"all":true}`.
The reply is `{"unread": 0}`.

Read state is per person, so every device sees it.

Opening the thing marks its items read on its own: for a list, through
`/api/next/lists/seen`.

### `GET /api/next/notifications/muted`

The reply is `{"groups":["list:abc123", …]}`.

### `POST /api/next/notifications/mute`

The body is `{"group":"list:abc123","muted":true}`. The reply is
`{"groups":[…]}`.

A muted group still gets items and list counts, but never a push.

### Settings

These use the existing settings API (`/api/settings/notify.kinds`).

- **Key `notify.kinds`.** The value is an object mapping a group to a mode:

  ```
  {"lists":"push","mentions":"push","calls":"push","meetings":"push",
   "calendar":"push","shares":"push","polls":"push"}
  ```

  A missing group means `"push"`. The modes:
  - `"push"`: shown in Notifications and pushed to devices;
  - `"app"`: shown in Notifications only;
  - `"off"`: neither.
- **Mentions and calls.** Chat messages and call rings still push as Chat's
  own settings say. For these two groups the setting only decides whether they
  show in Notifications, so show them as on/off.
- **Quiet hours.** `notify.quiet_hours` (already there) now also holds back
  the pushes Notifications sends: lists, meetings, polls, shares and bookings.
  During quiet hours items are still kept. Calls and chat are not affected.

### Push

- A push from Notifications uses the existing collab push shape, with `kind`
  `"collab"`.
- Its tag is `aird-n-<group>`, so a newer push for the same list or meeting
  replaces the older one on the phone.
- `url` is the item's url.
- Open tabs also get the usual `chat_notify` toast frame for it.

## Lists: who changed what

### `GET /api/next/lists/activity?list=<listId>`

This needs the `lists` plugin and the right to open the list (404
`not_found` otherwise).

```
{
  "listId": "abc123",
  "seenAt": 1766120000000 | null,      // when you last looked; null = never
  "changes": 6,                        // marks + removed
  "marks": [
    {"itemId":"i1","change":"checked","by":"asha","at":1766129000000},
    {"itemId":"i2","change":"added","by":"ravi","at":1766128000000},
    {"itemId":"i3","change":"edited","by":"meena","at":1766127000000,"before":"Tomatoes"}
  ],
  "removed": [
    {"itemId":"i9","by":"ravi","at":1766126000000,"text":"Biscuits",
     "item":{"text":"Biscuits","kind":"checkbox","done":false,"depth":0,
             "order":"a0V","notes":"","labels":[]}}
  ],
  "entries": [ActivityEntry…],          // newest first: the last 30 days, up to 300
  "people": [{"username":"asha","name":"Asha Rao"}, …]   // everyone named above
}
```

- **`marks`:** the net change of each item since `seenAt`, counting other
  people's changes only.
  - `change` is one of `added`, `edited`, `checked`, `unchecked`, `notes`,
    `due` or `changed` (more than one of the last four).
  - `by` is the last person who changed it.
  - These cases leave no mark:
    - check then uncheck;
    - an edit back to the old text;
    - a move;
    - anything you did yourself.
  - An item added and then edited is `added`.
  - An item added and then deleted shows nowhere.
- **`removed`:** items deleted since `seenAt` that existed before then.
  - `item` is enough to put the item back with the usual `set` create (a new
    id is fine).
  - The rows are grouped on screen by `by`.
- **`entries`:** the full history, including your own changes.

  ```
  {"id":"a_51","by":"asha","at":1766129000000,"action":"check",
   "itemId":"i1"|null,"text":"Milk","before":"…"?,"after":"…"?}
  ```

  - `action` is one of `add`, `edit`, `check`, `uncheck`, `delete`, `move`,
    `note`, `due`, `members`, `labels` or `rename` (`itemId` null; `before` and
    `after` are the titles).
  - `text` is the item's text at that moment.
  - The Activity panel groups entries by person within 10 minutes. A row's
    history is the entries with its `itemId`.
- **When there's no `seenAt` yet** (you've never opened the list), the window
  starts just before the first change anyone made after you were added.

### `POST /api/next/lists/seen`

The body is `{"listId":"abc123"}`. The reply is
`{"seenAt":1766130000000,"unread":{"total":4}}`.

- Send it about a second after the list is on screen, with the window focused.
- Send it again about a second after a live change arrives while it's still on
  screen, and on leaving the list.
- It also marks the list's notifications read.

### `GET /api/next/lists/unread`

The reply is `{"total":4,"lists":[{"id":"abc123","count":3},…]}`.

- `count` is the number of items with a mark or a removal, the same number as
  `changes`.
- Lists with nothing new are left out.
- Your own changes never count.

### Alerts

The client sends nothing for alerts: the server does all of it.

- A change by someone starts a wait for each other member. The alert goes 2
  minutes after the last change, or 10 minutes after the first, whichever
  comes first.
- The text is worked out from the net change when the alert is sent:
  - **One person:** "Asha checked Milk and Eggs and added Bread".
  - **Several:** "Asha, Ravi and 1 other made 9 changes".
- If the net change is nothing (check then uncheck, or you looked meanwhile),
  no alert goes, and an unread `list.changes` item for that list is taken back.
- Each alert is a `list.changes` Notification, pushed if the settings allow
  it.

## Blinks

Blinks are text, photo and video posts that last 24 hours.

- Everything is under `/api/next/blinks`.
- It needs the `blinks` flag (404 `disabled` when it's off) and the `blinks`
  plugin (403 `forbidden`). Both are on for everyone by default.
  `/api/me` shows `plugins.blinks`.
- Errors may carry the field at fault: `{"error":"bad_request","detail":"bg"}`.
- Someone who may not see a blink gets 404 `not_found` for it and its files,
  as if it weren't there. So does everyone, once it has expired.
- Ids are 16 to 40 characters from `A–Z a–z 0–9 _ -`.

### Who sees a blink

The audience is fixed when the blink is posted. Later chats, tags or hides
don't change who sees an existing blink. There is no "everyone".

```
{"mode":"chats","people":[],"tag":null,"hide":["dee"]}
{"mode":"only","people":["ben","cleo"],"tag":12,"hide":[]}
```

- **`chats`:** the people you have a direct chat with that both of you
  accepted.
- **`only`:** these `people` (usernames), and everyone in your user tag `tag`
  (its id), or both. It needs at least one of the two.
- **`hide`:** never these people, in either mode.
- Up to 500 names in each list. Names match case-insensitively.
- An unknown person in `people` is refused (400 `bad_audience`, detail
  `people`). Unknown names in `hide` are dropped. A tag that isn't yours is
  refused (detail `tag`). You are never in your own audience.
- **The default** is your last choice. Posting saves it. Without one it is
  `{"mode":"chats"}`.

### Live updates

Subscribe to the topic `blinks` (no scope). It sends:

```
{"type":"live_state","topic":"blinks","accountId":"me","changed":{"Blink":"<state>"}}
```

- The frame carries no data: fetch `rings` again (debounce it by about 500 ms).
- It goes to the poster and the whole audience on post, delete and expiry.
- It goes to the viewer and the poster on a first view (the ring turns grey;
  "Seen by" moves).
- It goes to you when you mute or unmute someone.

### `GET /api/next/blinks/rings`

The ring strip:

```
{
  "me": Ring | null,         // your own live blinks; null when you have none
  "rings": [Ring…],          // everyone whose live blinks you may see
  "state": "9f2c…"           // changes whenever anything in this reply would
}
```

A `Ring`:

```
{"username":"ben","name":"Ben Das","avatarUrl":"/api/avatar/ben",
 "count":3,"unseen":1,"seenAll":false,"latestAt":1766130000000,
 "muted":false,"mine":false}
```

- `me` has `"mine":true`, `"unseen":0` and `views`: the views of all your
  live blinks together.
- `rings` come in strip order:
  1. people with something you haven't seen;
  2. then people you've seen everything from;
  3. then people you muted.
- Inside each group the newest `latestAt` comes first, then by username.
- Show your own ring first, with a "+". When `me` is null and `rings` is
  empty, show only the "+".
- A muted ring is never coloured.

### `GET /api/next/blinks/list?by=<username>`

One person's live blinks that you may see, oldest first (the order they play
in). `by` may be your own username.

```
{"person":{"username":"ben","name":"Ben Das","avatarUrl":"/api/avatar/ben","muted":false},
 "blinks":[Blink…]}
```

- An unknown username is 404 `not_found`.
- A person with nothing for you gives an empty `blinks`.
- Start at the first blink with `"seen":false`, else the first.

A `Blink`:

```
{
  "id": "Hk3…",
  "by": "ben",
  "kind": "text" | "photo" | "video",
  "createdAt": 1766130000000,
  "expiresAt": 1766216400000,      // createdAt + 24 h
  "seen": false,                   // you saw it (always true for your own)

  // text
  "text": "Good morning", "bg": 3, "font": 1,

  // photo and video
  "caption": "Sunset",             // "" when none
  "mediaUrl": "/api/next/blinks/media/Hk3…",
  "mediaType": "image/webp" | "video/mp4" | "video/quicktime" | "video/webm",
  "width": 1080, "height": 720,

  // video only
  "durationMs": 12500,
  "thumbUrl": "/api/next/blinks/thumb/Hk3…",

  // your own blinks only
  "views": 4,
  "audience": {"mode":"chats","people":[],"tag":null,"hide":[]}
}
```

- **`bg`:** 8 backgrounds (0–7).
- **`font`:** 3 fonts (0 clean, 1 serif, 2 typewriter).
- **Colours:** the web app draws backgrounds 0–7 from the theme's primary,
  secondary, accent, info, success, warning, error and neutral colours. Use
  the same order.
- **Others' blinks** never have `views` or `audience`. Nobody sees who else
  viewed a blink.

### `POST /api/next/blinks/text`

```
{"text":"Good morning","bg":3,"font":1,"audience":Audience}
```

- **`text`:** up to 300 characters, after trimming. Control characters are
  removed and line breaks kept.
- **`bg` and `font`:** default 0.
- **`audience`:** leave it out to use your default.
- **The reply:** `{"blink": Blink}`.
- **Errors:**
  - 400 `bad_request`, detail `text` (empty), `bg` or `font`;
  - 400 `too_long`, detail `text`;
  - 400 `bad_audience` with the field;
  - 429 `too_many`: you have 50 live blinks.

### `POST /api/next/blinks/media`

`multipart/form-data`, with the `X-XSRFToken` header. The fields:

| field | | |
|---|---|---|
| `kind` | required | `photo` or `video` |
| `file` | required | the photo or video |
| `poster` | video: required | a still from the video, JPEG or WebP, up to 2 MB, made by the client |
| `duration` | video: required | its length in seconds, for example `12.48` |
| `caption` | optional | up to 200 characters |
| `audience` | optional | the audience as JSON text; leave it out to use your default |

- **The whole request** may be up to 63 MB (413 `too_large`).
- **A photo** may be up to 15 MB as sent. JPEG, PNG, WebP, GIF (its first
  frame), and HEIF or AVIF where the server can read them; up to 60
  megapixels.
  - The server turns it the right way up and shrinks it to at most 1080 px on
    the long side.
  - It keeps only that WebP copy, without EXIF or any other metadata. The
    original isn't kept.
- **A video** may be up to 60 MB and 60 seconds. The server refuses
  `duration` over 61, so stop recording at 60.
  - MP4, MOV and WebM are kept exactly as sent.
  - The type is read from the file's first bytes; its name and the type sent
    don't count. An audio-only MP4 is refused.
- **The reply:** `{"blink": Blink}`.
- **Errors:**
  - 400 `bad_request`, detail `kind`, `file`, `duration` or `poster`
    (missing or unreadable);
  - 400 `bad_type`, detail `file` or `poster`;
  - 400 `too_long`, detail `duration` or `caption`;
  - 413 `too_large`, detail `file` or `poster` (or none, for the whole
    request);
  - 413 `quota_exceeded`;
  - 400 `bad_audience`;
  - 429 `too_many`.

### `GET /api/next/blinks/media/<id>` and `GET /api/next/blinks/thumb/<id>`

The photo or video, and a video's poster frame (always `image/webp`; a photo
has none).

- Only the poster and the audience may fetch them. Send the session cookie,
  as for any other call.
- `HEAD` works too.
- **Headers:** `Content-Type` as `mediaType`, `Cache-Control: private,
  max-age=3600`, `X-Content-Type-Options: nosniff`, `Accept-Ranges: bytes`.
- **Ranges:** `Range: bytes=…` (one range) answers 206 with
  `Content-Range`. A start past the end answers 416 with
  `Content-Range: bytes */<size>`.

### `POST /api/next/blinks/view`

The body is `{"id":"Hk3…"}`. Send it when a blink is on screen.

- The reply is `{"id":"Hk3…","seen":true,"first":true}`.
- A view is kept once, with the time of the first one: `first` is false after
  that.
- Viewing your own blink keeps nothing.

### `GET /api/next/blinks/viewers?id=<id>`

Who saw your blink, newest first. Only the poster may ask: anyone else gets
404.

```
{"id":"Hk3…","count":2,
 "viewers":[{"username":"cleo","name":"Cleo","avatarUrl":"/api/avatar/cleo","at":1766131000000}, …]}
```

### `POST /api/next/blinks/delete`

The body is `{"id":"Hk3…"}`. Only the poster may delete a blink early (404
otherwise).

- The reply is `{"id":"Hk3…","deleted":true}`.
- The file, its views and its storage go at once.

### `POST /api/next/blinks/mute` and `GET /api/next/blinks/muted`

The body is `{"username":"ben","muted":true}`. The reply is
`{"username":"ben","muted":true}`.

- **What muting does:** a muted person's ring goes last and is never
  coloured. Their blinks still open, and they are never told.
- **Errors:**
  - 400 `bad_request`, detail `username` (missing, or yourself) or `muted`
    (not a boolean);
  - 404 `not_found` for an unknown person.
- **`GET /api/next/blinks/muted`** replies `{"usernames":["ben", …]}`.

### `GET /api/next/blinks/audience` and `POST /api/next/blinks/audience`

`GET` gives what the audience picker needs:

```
{"audience":{"mode":"chats","people":[],"tag":null,"hide":[]},   // your default
 "chats":[{"username":"ben","name":"Ben Das","avatarUrl":"/api/avatar/ben"}, …],
 "tags":[{"id":12,"name":"Family","count":4}, …]}
```

- `chats` are the people "People I chat with" reaches.
- `tags` are your user tags.
- **`POST`:** the body `{"audience":Audience}` changes the default without
  posting. The reply is `{"audience":Audience}` as stored (names in their
  real case, unknown hides dropped). It refuses what posting refuses.

### Expiry and storage

- **After 24 hours** a blink is gone from every reply and its files answer
  404, at once.
- **Every 5 minutes** the server deletes expired blinks: their file, poster
  frame and views.
- **Storage quotas:** when they are on, a blink's stored bytes (the WebP
  photo, or the video and its poster frame) count against the poster's quota
  while it lives (413 `quota_exceeded` when it doesn't fit). They are given
  back on delete or expiry.
- **Where files live:** in the poster's home, in `.aird-blinks`. Files never
  lists that folder.

### Replying

A reply or a quick reaction is an ordinary direct chat message to the poster,
sent through the usual chat send path. The text is:

```
Replied to your blink: <reply text or emoji>
```

There is no Blinks call for it. If there's no direct chat yet, start one the
usual way (`POST /api/chat/conversations {"username":"ben"}`).

The web app's quick reactions are ❤️ 😂 😮 😢 👏.

### Playing

These are the web app's rules. Use the same ones.

- **Timing:** a photo or text shows for 5 seconds, a video for its length.
- **Moving:**
  - tap the right two thirds (or →) for the next blink, the left third (or ←)
    for the one before;
  - after a person's last blink, play the next ring that has something unseen
    and isn't muted;
  - hold (or Space) to pause;
  - swipe down (or Escape) to close.
- **Sound:** the first video starts muted, with a button for sound.
