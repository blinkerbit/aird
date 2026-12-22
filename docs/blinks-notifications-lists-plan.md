# Blinks, Notifications, and who changed a shared list

Three features in one release:

1. **Blinks**: 24-hour text, photo and video posts, like WhatsApp Status or
   Instagram Stories.
2. **Notifications**: one place, in the web app and the Android app, for
   updates that aren't chat messages.
3. **Shared list changes**: alerts and unread counts like chat, and a calm way
   to see who changed what.

The parts share one base. A list change feeds Notifications, and a Blink reply
lands in chat.

## What's there today

- **Lists:**
  - Checking or unchecking an item records no person anywhere
    (`lists_db.patch_item`).
  - Adds, edits and deletes made in the new list app record the person only
    in `list_ops`.
  - Edits in the new list app send no notification, and nothing counts unseen
    changes.
  - The live frames only say "this list changed", not who changed what.
- **Notifications:**
  - Nothing is kept. Every alert is a socket frame plus a push retry row,
    which is deleted after an hour (`notify_outbox`).
  - There is no bell or notification list.
  - Badges exist: `setBadge` and manifest `nav.badge`, used by Chat and Mail.
- **Media:**
  - Chat uploads, quota checks and Pillow exist.
  - Chat video is served without Range, so it can't seek well.
  - There is no ffmpeg on the server.
  - Chat media is stored unencrypted.
  - Freed bytes are never given back to the quota.
- **People:** `/api/users/search` searches every user on the server; there is
  no organisation boundary. So nothing may be shown to "everyone".

## 1. Blinks

**The name.** "Blinks": they're gone in a blink, and the word echoes
Blinkerbit. "Post a blink". "Asha's blinks". Other names if you prefer:
*Glimpses* or *Moments*.

**What you can post:**
- **Text:** up to 300 characters, on one of 8 background colours, in one of 3
  type styles.
- **Photo:** up to 15 MB. The server makes a 1080 px WebP with Pillow and
  keeps only that.
- **Video:** up to 60 seconds and 60 MB, recorded or picked. It is kept as
  uploaded: MP4, WebM or MOV.
  - The browser makes the poster frame and checks the length before upload,
    so the server needs no ffmpeg.
  - It is served with Range, so it starts at once and can seek.
- A caption on photos and videos, up to 200 characters.
- Several blinks a day. They play in the order posted.

**Who sees them.** Chosen per blink; the last choice becomes the default:
- **People I chat with:** anyone you have an accepted chat with. This is the
  default.
- **Only…:** picked people, or one of your tag groups.
- **Hide from…:** people you exclude from either of the above.

There is no "Everyone" choice: the server holds several customers, and
`/api/users/search` sees all of them.

**Where they show:**
- **Chat:** a strip of rings at the top of the chat list.
  - Your own ring comes first, with "+".
  - Then people with blinks you haven't seen, with a coloured ring, newest
    first.
  - Then the ones you've seen, with a grey ring.
- **Avatars:** the same ring appears on that person's avatar in chat headers
  and the chat list. Tapping it opens their blinks.
- **Blinks section:** a full page at `/blinks` (Phone: More → Blinks). It has
  every ring and "Your blinks", with who saw each one.

**The viewer:**
- It covers the screen, with progress segments along the top.
- Moving through blinks:
  - tap right or left, or use the arrow keys;
  - hold, or press space, to pause;
  - swipe down, or press Esc, to close.
- Video plays with sound off on the first blink, with an unmute button.
- **Reply:** "Reply to Asha…" at the bottom, and five quick reactions. Both
  go to your chat with Asha as a message that quotes a thumbnail of the
  blink. Replies are ordinary chat, with chat's own notifications.
- **On your own blinks:**
  - "Seen by 7" opens a list of names and times.
  - You can delete a blink early.
- **Mute:** long-press a ring, or use its menu, to mute someone's blinks.
  Their ring moves to the end and is never coloured.

**Life and storage:**
- A blink is deleted 24 hours after it's posted: its file, its row and its
  viewers. A `next/jobs` sweep runs every 5 minutes.
- Files are stored in the poster's home under `.aird-blinks/`.
- While it lives, a blink counts toward the poster's storage quota. The bytes
  are given back when it goes; give chat media back the same way.
- Each file request is checked against the blink's audience.
- Blinks are not end-to-end encrypted, the same as chat media today. The
  composer says: "Blinks are visible to the people you choose for 24 hours.
  People can still take screenshots."
- Admin: a `blinks` plugin in Admin → Plugins, on for everyone by default.

**Notifications.** None for new blinks, as WhatsApp does it: rings are enough.
Replies notify as chat does.

## 2. Notifications

The plain name, with a bell icon.

**Where:**
- **Desktop:** a bell in the left rail above Account, with the unread count.
  - Clicking it opens a side panel, the existing `SidePanel`.
  - `/notifications` shows the same list as a full page.
- **Phone:** a bell section in the bottom bar with its count.
  - People who move it into More see the count on the More tab.
- **Android:** a Notifications screen using the same API (brief at the end).

**What goes in.** Everything that isn't a chat message. Chat keeps its own
badge, so nothing is counted twice:

| Kind | Example |
|---|---|
| List changes | "Asha checked 3 items in Groceries" |
| List reminders | "Pay rent is due" |
| Mentions | "Ravi mentioned you in Design" (in chat, polls and lists) |
| Missed calls | "Missed video call from Asha" |
| Meetings | "Ravi invited you to Design review · Mon 10:00"; "Design review started" |
| Calendar | invitations and changes from other people |
| Bookings | requested, booked, moved, cancelled |
| Shares | "Meena shared 'Q4 report' with you" |
| Polls | "4 new votes on Lunch?" (organiser) |

**Each item:**
- an avatar or icon, one line, a time, and an unread dot;
- a click opens the thing and marks the item read.

**Grouping:**
- Groups are **Today**, **Yesterday** and **Earlier**.
- Updates to the same thing merge while unread: "Asha and Ravi made 7 changes
  in Groceries". They don't come in as 7 rows.

**Filters and actions:**
- Filters are All, Mentions, Lists, Meetings and Calendar.
- "Mark all read".
- Each item has a menu with "Turn off for this list" (or meeting), which
  mutes it.

**Read state stays honest:**
- Opening the list, meeting or share any other way also marks its items read.
- Read state is shared across your devices.

**Storage:**
- A new `notifications` table with these columns: id, username, kind,
  group_key, actors (JSON), count, title, body, url, created_at, updated_at,
  read_at.
- Items are kept 30 days, at most 500 per person.
- The socket frame `notification {item, unread}` keeps every open tab and app
  current.
- Push goes through the existing `deliver()` and outbox, with one push tag per
  group, so a newer push replaces the older one on the phone.

**Settings.** Profile → Notifications gets one row per kind, each set to
"In Aird and push", "In Aird only" or "Off". Quiet hours now hold back every
push, not only mail and calendar.

## 3. Shared lists: alerts, counts, and who changed what

### The server

- **Every change gets a person.**
  - A new `list_activity` table: id, list_id, item_id, actor, action, field,
    before, after, at.
  - Actions are add, edit, check, uncheck, delete, restore, move, note, due,
    and member.
  - It's written at the one place each change lands: `lists_db` add, patch,
    delete, reorder and members.
  - Those functions take `actor`, so the new list app, the old REST API and
    sync all record it.
  - Rows are kept 30 days.
- **Last seen:** a `list_seen(list_id, username, seen_at)` row per person.
  - It moves forward while the list is on screen and the window has focus.
    The client sends "seen" a second after changes arrive and on leaving.
  - Changes that arrive while you watch count as seen.
- **Net change.** Changes by others since you last looked are folded per item
  to what is different now:
  - check then uncheck: nothing changed;
  - add then delete: nothing;
  - add then edit: added, with its final text;
  - several edits: one edit, from your last seen text to now. If the text is
    back where it was: nothing.
  - anything then delete: removed, shown with its last text;
  - moves: never counted or notified. They're shown in Activity only.
  - several people on one item: the item shows the last person, and its
    history shows everyone.
  - your own changes never count for you.
- **Counts:**
  - Per list, the number of items with a net change since you last looked.
    The Lists nav badge adds them up, like chat's.
  - A list you've muted still shows its count but sends no push, as chat
    does.
- **Alerts:** one per list and per person, sent after a pause:
  - A change starts a wait. The alert goes after 2 minutes with no new change,
    or 10 minutes after the first one, whichever comes first.
  - The text is worked out from the net change when it's sent. If that is
    nothing, nothing is sent.
  - If you have the list open when it would go, nothing is pushed and it
    counts as seen.
  - It goes to Notifications (merged into the list's item) and, by your
    settings, to push.
  - **One person:** "Asha checked Milk and Eggs and added Bread in
    Groceries".
  - **Many changes:** "Asha, Ravi and 1 other made 9 changes in Groceries".
- **Live frames gain who:** `live_state` adds `by` (username) for each changed
  item, so open lists can show the person at once.

### The list screen

The rule: **show who changed what only where you look, and let it fade once
you've seen it.** Nothing pops up and nothing blocks.

1. **The "since you last looked" line.** A slim line under the list title:
   - It shows the changers' avatars stacked, "7 changes since yesterday
     18:40", **Show only changes**, and **Mark as seen**.
   - It appears only when there's something new.
   - It folds away 3 seconds after you've scrolled past every change, or at
     once on Mark as seen.
2. **Each person has a colour.**
   - It comes from their username, out of 8 colours that read well in light
     and dark.
   - The same colour is used on their avatar in the line and on their rows,
     so the eye matches people to changes without reading.
3. **Changed rows:**
   - a 3 px edge in the changer's colour on the left;
   - a 16 px avatar at the right end, in place of a label;
   - a small word only where the row can't show it by itself: **new**, or
     **edited**. For an edit, the tooltip shows the old text struck through;
   - hover, or press and hold on phones, shows the history: "Ravi added ·
     09:10 → Asha checked · 10:42".
   - A check by someone else is a filled tick in their colour until you've
     seen it, then the normal tick.
4. **Removed items:**
   - One folded ghost row where they were: "2 removed by Ravi".
   - Tapping it shows them struck through, with **Restore** for people who
     can edit.
5. **Show only changes.** Folds unchanged rows into "… 23 more" breaks. This
   is for long lists; your place is kept when you turn it off.
6. **Live changes while you watch:**
   - The row changes in place with one 1.2 s wash of the changer's colour.
   - Their name slides out beside the avatar for 3 s, then the row looks
     normal: you saw it.
   - An item being edited right now shows that person's small avatar at the
     caret.
   - Avatars of people with the list open sit beside the title, from the
     existing `live_presence`.
7. **Activity.** A button opens the side panel with a timeline by person and
   time: "Asha · 10:40 — checked Milk, Eggs; added Bread".
   - Tapping an entry scrolls to the row and gives it the same wash.
   - Moves and restores show here.
8. **The Lists rail** shows a count on each list with unseen changes and puts
   its title in bold, as chat does.
9. **Motion:** every highlight and slide follows `prefers-reduced-motion`.
   With reduced motion, changes appear and go without movement.

### Edge cases

| Case | What happens |
|---|---|
| Check, then uncheck within the wait | Net nothing: no alert, no highlight |
| Check, uncheck, then check again | Shows as checked by the last person |
| 3 people change the list; a 4th opens it | Line: 3 avatars and "n changes". Each row is marked by its last changer; its history shows all |
| Edited back to the original text | Not shown as changed |
| Added, then deleted before anyone looked | Never shown |
| Deleted item | A ghost row, restorable by editors |
| A bulk action (clear all checked) | One activity entry, "Ravi cleared 12 checked items", and one ghost row |
| An offline change arriving late | Timed when the server gets it |
| You make the change yourself | Never counted, alerted or highlighted for you |
| The list is open on screen | Live wash only; no count, no push |
| A muted list | Counted and highlighted; no push |
| A removed member | Gets nothing more; their past changes keep their name |
| A reminder fires | Its own Notifications item, as today |

## 4. Android

After the build I'll write `docs/blinks-notifications-android.md` with the
exact API and behaviour for the Android session to build:
- the Blinks strip and viewer, and posting from the camera;
- the Notifications screen, its count, and push tap targets;
- list counts and the "since you last looked" marks.

## How it's built and checked

- **Order, all in one release:**
  1. list activity and its writers;
  2. the notifications store, API and settings;
  3. list alerts, counts and the list screen;
  4. the Notifications bell and page;
  5. Blinks: server, ranged media, viewer and composer.
- **Tests:**
  - server: net change for each edge case above, the alert timing, read
    state, audience checks, the 24-hour sweep and the quota give-back;
  - web: the line, row marks, ghost rows, live wash, the bell and the Blinks
    viewer.
- **Before release:** a two-person run on a test server with test accounts.
- **Deploy:** as usual: back up `aird/static/app`, `web:build`, restart, watch
  the log.
