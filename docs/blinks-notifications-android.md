# Android brief: Blinks, Notifications, and who changed a list

These three features went live on example.net on 2026-12-19. The web app has
them; this brief is what the Android app needs to match.

- The exact API (fields, errors, limits) is in
  `docs/blinks-notifications-api.md`.
- The product rules are in `docs/blinks-notifications-lists-plan.md`.

Read the API doc first. This brief says what to build and where it differs
from the web.

## What changed under you

- **List pushes:** single item edits no longer push straight away. Before,
  every add, check or remove made by the old REST API (`/api/lists/...`) sent
  a push to the other members.
  - Now nothing goes at once. One push goes per list after a pause: 2 minutes
    after the last change, at most 10 minutes after the first.
  - It says what really changed, for example "Asha checked Milk and Eggs and
    added Bread".
  - It still comes as the same collab push and `chat_notify` socket frame
    (`kind: "collab"`, `collab_kind: "list"`, `collab_id`).
  - The push tag is now `aird-n-list:<listId>` instead of `aird-list-<listId>`.
    Show the newest push for a tag in place of the older one.
- **New pushes:** a list shared with you, a meeting invite, and files shared
  with you now push, with tags `aird-n-<group>`. List reminders, meeting
  started and poll pushes keep their old tags (`aird-<kind>-<id>`).
- **Settings:** a person can now turn whole kinds off or to "in Aird only"
  (`notify.kinds`). The server then sends no push, so there's nothing for the
  app to filter.
- **Quiet hours:** `notify.quiet_hours` now also holds back pushes for lists,
  meetings, polls, shares and bookings. Calls and chat are unchanged.
- **Who changed what:** every list change made by any client now records who
  made it. That includes the old REST API and `/api/lists/<id>/sync`. Nothing
  changes in how you send them.
  - For `sync`, send the signed-in person's username as `actorId` (or leave it
    out). A device id there shows up as the person's name in Activity.

## 1. Notifications screen

- **Where:** a bell in the top bar of the main screen with the unread count,
  opening a Notifications screen.
- **Data:** `GET /api/next/notifications?filter=&before=&limit=` and
  `/unread`.
- **The list:**
  - groups Today, Yesterday, Earlier (by `updatedAt`, in local time);
  - each row: up to two actor avatars (`/api/avatar/<username>`) with "+N"
    from `actorCount`, or the kind's icon;
  - `title`, `body`, a relative time, and an unread dot when `readAt` is null;
  - when `count > 1`, say "7 updates" (the body already sums it up).
- **Tap:** POST `/read {"ids":[id]}`, then open `url` inside the app:
  - `/lists?id=` → the list;
  - `/meet/<slug>` → the meeting;
  - `/chat?c=` → the chat;
  - `/polls?id=` → the poll;
  - `/shared/<id>` → the share;
  - `/booking/...` → booking.
  - Anything else opens in the web view.
- **Filters:** All, Mentions, Lists, Meetings, Calendar.
- **Actions:**
  - "Mark all read" (`{"all":true}`);
  - a long-press menu with "Turn off for this list / meeting", which is
    `POST /mute {"group": <the item's group up to its second colon>, "muted": true}`.
- **Live:** follow the `notifications` topic on the socket. On
  `changed.Notification`, wait 500 ms and refetch the count, plus the first
  page if the screen is open.
- **Unknown kinds:** show them with a bell icon. Never drop them.
- **Settings screen:** one row per group with three choices: In Aird and push
  / In Aird only / Off. The groups are lists, meetings, calendar, shares and
  polls.
  - Mentions and calls are only on/off (their pushes follow Chat's own
    settings).
  - Read and write `/api/settings/notify.kinds` with its `version`, as the
    other settings do.

## 2. Shared lists: counts and who changed what

- **Counts:** `GET /api/next/lists/unread` gives `{total, lists:[{id,count}]}`.
  - Show `count` on each list in the lists screen, with its title bold, and
    `total` on the Lists tab, like chat's unread.
  - Refetch on `changed.ListUnread` from the `notifications` topic (500 ms
    debounce).
- **Seen:** POST `/api/next/lists/seen {"listId"}`:
  - about 1 s after a list is on screen and the app is in front;
  - again about 1 s after a change arrives while it's still on screen;
  - and when leaving the list.
  It also marks that list's notifications read.
- **The list screen.** Fetch `GET /api/next/lists/activity?list=<id>` when it
  opens, before posting seen, and again on each live change.
  - **Since-you-last-looked line:** when `changes > 0`, a slim line under the
    title: the changers' avatars, "6 changes since yesterday 18:40", "Show
    only changes", and "Mark as seen". It folds away after you've scrolled past
    the changes, or at once on Mark as seen.
  - **Person colours:** each person gets one of 8 stable colours from a hash of
    the username. Use the same palette for avatar rings and row edges. The web
    uses 32-bit FNV-1a over the UTF-16 code units of the lowercased username,
    mod 8 (`web/src/apps/lists/data/who.ts`); match it so a person has the same
    colour on both.
  - **Each row in `marks`:**
    - a 3 dp edge in the changer's colour, and a small avatar at the end;
    - the words "new" for `added` and "edited" for `edited`. Long-press
      shows the old text (`before`) struck through, and the row's history
      from `entries` with that `itemId` ("Ravi added · 09:10 → Asha checked ·
      10:42");
    - a check by someone else shows as a tick in their colour until seen.
  - **`removed`:** one folded row per person where the items were ("2 removed
    by Ravi"). Expanding it shows them struck through, with Restore for
    people who may edit. Restore re-creates the item from `item` through your
    usual create call.
  - **Live changes while the list is open:** the changed row gets a short
    wash of the changer's colour, and their name for 3 s. Don't animate when
    the system's "remove animations" is on.
  - **Activity:** a screen or bottom sheet with `entries` grouped by person
    within 10 minutes: "Asha · 10:40 — checked Milk, Eggs; added Bread".
    Tapping an entry scrolls to the row.
- **What the server already folds away:**
  - check then uncheck;
  - an edit back to the old text;
  - add then delete;
  - moves;
  - your own changes.
  Show `marks` and `removed` as they come. Don't work the net change out
  again.

## 3. Blinks

- **The ring strip:** at the top of the chat list, from
  `GET /api/next/blinks/rings`.
  - Your own ring comes first, with "+".
  - Then unseen (coloured ring), seen (grey), and muted (grey, last), in the
    order the server gives.
  - When nobody has blinks for you and you have none, the strip is just your
    "+". The web keeps the strip compact; do the same.
- **Rings on avatars:** the same ring on a person's avatar in chat rows and in
  the DM header. Tapping it opens their blinks.
- **The viewer:** `GET /list?by=<username>`, full screen, starting at the
  first unseen blink.
  - Progress bars at the top; tap right/left to move; hold to pause; swipe
    down to close.
  - Photo and text blinks last 5 s; video lasts its own length. Start video
    muted, with an unmute button.
  - POST `/view {"id"}` when each blink first shows.
  - **Reply and react:** "Reply to <name>…" and 5 quick reactions send an
    ordinary chat message to your DM with them: "Replied to your blink:
    <text>". This uses the normal chat send, so it is encrypted like any
    message.
  - **Your own blink:** "Seen by n" opens `/viewers?id=` (names and times),
    plus Delete (`/delete`).
  - **Mute:** long-press a ring for Mute / Unmute (`/mute`).
- **The composer:**
  - text (300 characters, 8 backgrounds, 3 fonts) → `POST /text`;
  - photo (15 MB) or video (60 MB, at most 60 s; record or pick) →
    `POST /media` multipart, with `durationMs` and a poster frame image for
    video. Make the poster from a frame of the video on the phone.
  - the audience picker: People I chat with / Only… (people or one of your
    tags) / Hide from…. The default comes from `GET /audience`.
  - The note: "Blinks are visible to the people you choose for 24 hours.
    People can still take screenshots."
- **Media URLs:** `mediaUrl` and `thumbUrl` need the session cookie, like other
  API calls. Video supports Range, so use a streaming player.
- **Live:** follow the `blinks` topic. On `changed.Blink`, refetch rings
  (500 ms debounce).
- **Expiry:** blinks vanish 24 hours after they're posted. The server stops
  returning them at once, and their files answer 404.

## How to test

1. Use two test accounts that have a DM with each other.
2. **Lists:**
   - Share a list with the second account.
   - Check and uncheck an item: no push after 2 minutes.
   - Check two items and add one: within 2 minutes, one push "… checked A and
     B and added C".
   - Open the list on the second phone: the line shows "3 changes", rows are
     edged in the first person's colour, and the Lists count clears.
3. **Notifications:** the push above is also in Notifications. Tap it: it
   opens the list and goes read on the web too.
4. **Blinks:**
   - Post a text, a photo and a 20 s video.
   - The second account sees a coloured ring, plays all three, replies (it
     arrives in the DM), and the ring turns grey.
   - "Seen by 1" lists them.
   - Mute from the second account: the ring goes grey and last.
5. **Settings:** set Lists to "In Aird only". Changes still show in
   Notifications but don't push.
