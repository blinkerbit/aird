# References across Aird: one sign per kind, a peek, then the full view

## Goal

Everything in Aird can be referenced from everywhere else:
- a person, an email, a list, a poll, a meeting, an event, a file or a tag;
- from a chat, an email, a list line or a poll.

You type the kind's sign and pick the item. It shows as a chip. Tapping the chip shows a peek; the peek opens the full view. Mentioning a person (`@`) also notifies them.

This plan replaces `docs/mentions-plan.md`. @mentions are one kind of reference here.

## What there is today

- **Chat:**
  - `@` people in groups;
  - `#` lists, `$$` polls and `//` meetings, linked to the chat's shelf;
  - `./` file paths.
- **Mail:** `@` in the composer adds the person to To.
- **Lists and Polls:** no references.
- **Underneath:**
  - one shared reference type (`EntityRef`) already names every kind;
  - every section already answers search: mail, calendar, contacts, lists, polls, tags and files.

  So the suggestion lists can reuse the search sections already have.

## Signs

| Kind | Sign | Example | Changes from today |
|---|---|---|---|
| Person: Aird people and your contacts | `@` | `@lakshmi` | now everywhere |
| Group: chat group, access tag, organization group | `@@` | `@@family` | new, see "Groups as people" |
| Tag | `#` | `#urgent` | `#` was lists in chat. Lists already show tags as `#name` |
| List | `$$` | `$$groceries` | was polls |
| Poll | `%%` | `%%trip-dates` | new sign |
| Meeting | `//` | `//standup` | same |
| Email | `>>` | `>>invoice-march` | new |
| Calendar event | `!!` | `!!dentist-dec21` | new |
| File | `~/` | `~/q3-report` | new. `./` paths in chat keep working |

- **Word prefixes:** `list:`, `poll:`, `meet:`, `mail:`, `event:`, `file:` and `tag:` open the same suggestions, for people who don't remember the signs.
- **Short names:**
  - Every chip is stored as its sign plus a short name, for example `$$groceries-nov7-ab12`.
  - Lists, polls and meetings have short names already.
  - Aird makes one for an email, event or file the first time it's referenced.
  - Stored text stays readable as plain text, so older apps and outside mail clients show something sensible.
- **Old chat messages keep working:**
  - An old `#name` opens the list if no tag has that name.
  - An old `$$name` opens the poll if no list has that name.
- **Typing a sign alone doesn't pick anything.** It shows recent items of that kind. Enter picks only after you've typed part of a name or used the arrow keys. So a message that is just "!!" or "//" sends as plain text.
- **Copy reference:** every item's menu gets it, including a chat message. Pasting a reference or an Aird link turns it into a chip.

## The peek and the full view

- **The chip:** the kind's icon and the item's title. A person shows as their name, for example **@Lakshmi**.
- **The peek:** hover on desktop or tap on a phone. On a phone it's a sheet from the bottom. It shows a small view of the item with its main action:

| Kind | Peek | Action |
|---|---|---|
| Person | picture, name, online now, email | Message, Call |
| List | title, "3 of 8 done", the first lines | tick a line |
| Poll | the question and current results | vote |
| Meeting | time, who's in | Join |
| Email | from, date, subject, first lines | Reply |
| Event | time, place, who's coming | Yes / No |
| File | thumbnail or first page, size | Download |
| Tag | how many items have it | — |

- **"Open large":** the item's own full view (list, poll, mail reader, event, file viewer) opens over the current screen. On desktop it's a large window; on a phone it's full screen. Back or Esc returns you where you were. "Go to Lists" (or Mail, and so on) leaves for that section.
- **"Linked from":** the peek and the full view list where the item is referenced, for example "In list Groceries, chat Family". So links work both ways.

## How it feels: motion

All of this goes through the kit's one motion module (`web/src/kit/motion`). Its speeds come from the theme. Under "reduce motion" and in Simple mode the durations drop to 0 and items simply appear.

- **The chip:**
  - its background tints on hover;
  - it presses in slightly when tapped;
  - it shows a focus ring for keyboard users;
  - the pointer becomes a hand.

  So every action shows it was noticed.
- **Opening the peek:**
  - on desktop it fades and grows from the chip itself (its origin is the chip), in about 150 ms;
  - on a phone the sheet slides up with a soft ease and can be dragged down to close;
  - a skeleton shows while it loads, and the content cross-fades in, so the card never jumps in size.
- **Hover timing on desktop:**
  - the peek opens after a short pause (about 300 ms), so passing over chips doesn't flash cards;
  - it stays open for a moment while the pointer moves from the chip into the card;
  - moving to the next chip slides the open card across instead of closing and reopening it.
- **Peek to "Open large":** the card grows into the large view, with the item's title and icon moving into place. This uses the browser's view transitions where available, and a scale-and-fade elsewhere. Closing shrinks it back into the chip.
- **Suggestions while typing:**
  - the list drops in under the caret;
  - the highlighted row slides as you arrow up and down;
  - a picked chip settles in with a quick fade and scale.
- **Results that change:** a vote in the peek animates the result bars, and a ticked line strikes through smoothly. The full views do the same.

## Mail: chips outside Aird are links

Most mail apps can't show chips or peeks, so every reference in a mail Aird sends is also an ordinary link.

- **In the HTML part,** each chip becomes a link that looks like a small pill, using inline styles that Gmail, Outlook and phone mail apps respect. Its text is the sign and the title, for example **$$ Groceries**, pointing at `https://aird.example.com/r/list/groceries-nov7-ab12`. Mail apps that drop the styling still show a normal underlined link with the same text.
- **In the plain-text part,** a reference reads `Groceries (list) <https://aird.example.com/r/list/groceries-nov7-ab12>`.
- **A mention** is a link to the person's Aird page, written as **@Lakshmi**. It works the way Outlook mentions do, so Outlook users who are mentioned also see it as a mention.
- **The `/r/…` link page:**
  - if you're signed in and can open the item, it opens the item's full view;
  - if you're signed in but can't, it shows "Only Ravi can open this", with an "Ask for access" button that notifies the owner;
  - if you're not signed in, you sign in first and then land on the item.

  The page is also shaped so that link previews in mail and chat apps show only the kind ("An Aird list"), never the item's title or contents.
- **Received in Aird Mail:**
  - every `/r/…` link turns back into a chip with its peek, whoever sent it and whichever app they used, even a link pasted in Gmail;
  - plain Aird links to a list, poll, meeting or mail get the same treatment.
- **Writing in the composer:** every sign works, not just `@`, and chips show as you write. A reference to your own email, event or file in a mail to Aird people asks "Let the recipients see it?", as in "Who can open what" below.
- **Outside recipients:** for a file, you can choose "Anyone with the link" when asked, which uses the existing public share links. Anything else needs an Aird sign-in to open.

## More features in this release

1. **Sign bar on phones:**
   - a thin strip above the keyboard (`@ # $$ %% // >> !! ~/`) inserts a sign in one tap;
   - a ➕ button opens a picker for every kind;
   - on desktop, Ctrl/⌘+K inside any text box opens the same picker.
2. **Drag and drop:** dropping an email, file, event, list or poll into any text box makes a chip. Aird's existing shared drag format carries it.
3. **Live chips:**
   - a meeting shows "Live now" with a soft pulse;
   - a list counts up ("3 of 8" to "8 of 8 ✓");
   - a poll shows "Closed";
   - an event shows "Moved to Fri".

   These use Aird's existing live updates.
4. **"Add to list" from anything:**
   - a chat message or an email becomes a list line that references it;
   - giving the line a due time makes it a reminder about that email.
5. **Jump to mentions:**
   - a long chat shows an @ button with a count, which steps through the messages that mention you;
   - lists and polls show an unread-mention dot.
6. **Signs in the search bar:** `$$gro` or `>>invoice` searches only that kind.
7. **A person's peek as a hub:** shared lists and polls, recent mail between you, and your next meeting together.
8. **`#` also tags:** `#urgent` in a list line or poll puts the tag on it, so it shows in Tags.
9. **Current titles, deleted items:**
   - chips always show the current title;
   - a deleted item's chip turns grey ("Deleted list") instead of opening a broken page.
10. **Pin anything to a chat's shelf:** emails, files and events can be pinned, not only lists, polls and meetings.
11. **Picker learns what you use:** the items you reference most and most recently come first, per person.
12. **Approve access requests in one tap:**
    - "Ask for access" arrives in Notifications and as a push, with Allow and Deny buttons;
    - one request per person per item per day.
13. **`@everyone` in group chats:**
    - it notifies all members;
    - members who muted the chat get it in Notifications but no push;
    - it can be used at most once every 10 minutes per chat.

    Group chats have no admins, so the 10-minute limit is the guard against noise.
14. **References in meeting and event descriptions,** for example an agenda like `$$q3-review`. Other calendar apps see links, as in mail.
15. **Android links open the app:** `/r/…` links open in the Aird app when it's installed. This goes in the Android brief.

## Edge cases

### Typing
- **A sign counts only at the start of a word.** Never inside:
  - a web address (`https://…//`);
  - an email address (`a@b.com`);
  - code (`` `x` `` or code blocks);
  - words like `wow!!`, `US$$` or `100%%`.
- **Plain-text quoted replies** (`>> text`) stay text, because a sign needs a name right after it.
- **Writing a sign as text:** "Keep as text" in the suggestions, or Esc, keeps it literal. A backslash also does (`\$$`).
- **Typing a sign alone and pressing Enter** sends the text, as planned.
- **Indian-language and other keyboards:** suggestions wait until a word is finished, as the chat box already does for Enter.
- **Two people with the same name** are told apart in the picker by username or email.
- **Ctrl/⌘+Z after picking** returns to what you typed (`$$gro`). It doesn't delete the chip and the text.
- **Deleting a chip:** the first Backspace selects it and the second removes it, so one stray key doesn't delete it.
- **List lines are plain text boxes.** While a line is being edited it shows the sign and short name; when it isn't, it shows the chip.
- **Copy and paste:** copying text with chips gives plain text with the signs and links, and pasting it into Aird makes chips again.
- **The same item twice in one text** gives one chip entry in "Linked from" and at most one notification.
- **At most 50 references per text.** Beyond that they stay plain text, so a huge paste can't slow a screen down.

### Finding the item
- **Bare short names are never guessed.** `$$groceries` typed by hand without picking stays text when more than one list could match; picking resolves it, as chat does today.
- **Emails:**
  - an email moved to another folder still opens; its id doesn't change;
  - in Trash it opens with an "In Trash" note;
  - once it's gone it's grey ("Deleted email").
- **Shared mailboxes:** the reference remembers which mailbox it came from. Anyone with access to that mailbox opens it normally, without a shared copy.
- **Files:**
  - Aird has no fixed id for a file, only its path. So renames and moves made in Aird update every reference.
  - A file renamed outside Aird shows "Moved or deleted" with a "Find by name" button.
  - A file on OneDrive or another cloud follows the same rules.
- **Repeating events:** the picker asks "This one (Mon 22 Dec)" or "The whole series". The peek shows the time in the viewer's own time zone.
- **Contacts who aren't on Aird:**
  - `@` works for them in Mail, where it adds them to To;
  - in chat, lists and polls they get no notification; the peek offers "Email them a link".
- **Removed accounts** show greyed: "Lakshmi (no longer on Aird)".
- **A section turned off for someone,** for example Lists: their chips of that kind are plain text with "Lists are off for you".
- **Guests on public list pages** see chips as plain text with no peek.

### Access and privacy
- **Access is checked each time someone opens a peek, never remembered between people.** Someone taken off a list loses the peek at once.
- **"Doesn't exist" and "you can't open it" look the same,** so nobody can test short names to learn what exists. The `/r/` page counts failed tries.
- **"Linked from" lists only places the viewer can open.** No counts of hidden places either, because a count also tells something.
- **"Give people here access?"** is offered only to people allowed to share the item. For a list that means the owner, or anyone when the owner allows passing it on.
- **Shared copies of emails:**
  - attachments over 25 MB are linked to the original, not copied;
  - a copy counts against the owner's storage, and the prompt says so;
  - access goes when the last reference in that place is removed, or the place is deleted.
- **A forwarded email or chat message** with references doesn't give new people access by itself. If the forwarder owns the item they're asked again; otherwise the new people see "Ask for access".
- **Drafts and unsent mail** don't notify or share anything until sent.
- **Notifications and push text** show titles, not signs: "Ravi: check Groceries".
- **Chat is end-to-end encrypted, so for chat the browser tells the server about references.** A false report can only add a "Linked from" entry inside a chat the sender is in, so it can't reach anyone else.

### Mail apps
- **Outlook Safe Links and Google redirects** wrap links. Aird unwraps them, so a received reference still becomes a chip.
- **The `/r/` page changes nothing when it's merely loaded.** Link previews and safety scanners that load it don't count as opening it and never send "Ask for access".
- **Pill colours** are readable in both light and dark mail apps.
- **Reply and forward quotes** keep the links working. In Aird they show as chips inside the quote.

### Edits and undo
- **An edited chat message, list line or poll question** notifies only for mentions added in the edit. Mentions removed within a minute take back the unread notification.
- **Deleting a message or line** removes its "Linked from" entries and takes back unread notifications.
- **Undo in Lists** reverses the notification too.
- **A duplicated list or line** keeps its references but doesn't notify anyone again.

### Speed and offline
- **A screen asks for all its chips in one request.** Answers are kept for a minute per person, and live updates refresh them.
- **Offline, chips show their last known title,** and the peek says "Offline".

### Accessibility
- **Chips are buttons with full labels,** for example "List Groceries, 3 of 8 done".
- **Keyboard:**
  - Enter opens the peek;
  - Shift+Enter opens it large;
  - Esc closes.
- **The peek:** on phones it's a dialog that holds focus; on desktop it's a popover that doesn't trap focus.
- **Screen readers** announce the suggestions as you move through them.
- **A long-press on a chip** opens Copy reference, Open large and Remove.

## Groups as people: `@@`

Anywhere you choose people, you can also choose a **group**, and it stays live: whoever joins gets access, and whoever leaves loses it. That covers:
- access tags;
- a list's or poll's people;
- a line's people;
- meeting invitees;
- who sees a Blink;
- files shared through a tag.

**The sign is `@@`.** One `@` is a person; two are a group, for example `@@family`. The picker shows three kinds of group, each labelled:

| Group | Who's in it | Who may add it |
|---|---|---|
| Chat group | its members who accepted the invite | its members |
| Access tag | the tag's people, including any groups on it | the tag's owner |
| Organization group, kept by the admin in Authentik | its members in Authentik | its members, and admins |

**When you pick a group,** you choose either:
- "Everyone in Family, now and later" (live), or
- "Just the 5 people in it now", which adds them one by one, as today.

This is the same choice as the "Include people who join later" switch built today for lists and polls in chats. That switch becomes one case of this, on the same code path.

**In text,** `@@family` in a chat, list or poll notifies everyone in that group who can open the place. `@everyone` stays as a shortcut for "this chat".

### How it works
- **Storage:** a new table `user_tag_groups(tag_id, kind, group_id)` sits beside `user_tag_members`. List, poll and line people get the same kind of group row.
- **Checking access:** the check becomes "you, or any group you're in". That set is worked out per person:
  - chat groups from your own chat mailbox;
  - tags from the database;
  - organization groups from Authentik, remembered for 5 minutes.
- **One helper for every check:** the six places that check tag access today each read `user_tag_members` directly:
  - files;
  - lists;
  - polls;
  - meetings;
  - Blinks;
  - live alerts.

  They all switch to one helper, so a group works the same everywhere.

### Edge cases
- **Pending invites** to a chat group count only once accepted.
- **Leaving a group** takes access away at once, unless you were also added on your own.
- **"Everyone in Family except Ben":** a group can have exceptions, kept as names, using the same exclusion list lists already have.
- **If the owner of a tag or list leaves the chat group** they added, the group stops giving access, and the owner gets a notification: "You left Family, so its members no longer get #project access". Otherwise someone outside a group could keep sharing with it.
- **A deleted group** shows "Deleted group" and gives nothing.
- **Tags inside tags:** at most 3 levels deep. A loop, for example tag A containing tag B containing A, is refused when saved.
- **Privacy:**
  - you can add a group only if you're in it;
  - the people field shows "@@Family · 5 people". Only the group's own members can expand it to see the names.
- **Joining:** someone who joins a group and gains access gets one quiet notification ("You can now open 4 items Ravi tagged #project").
- **Leaving** sends nothing.
- **Big groups and organization groups:** membership is remembered briefly (5 seconds for chats, 5 minutes for Authentik), so access checks stay fast. An admin's change in Authentik applies within 5 minutes.
- **Alerts** (lists, polls, mentions) follow the live membership, as they already follow access.

## Automatic tags (system tags)

Aird puts some tags on things by itself, so they organize themselves. They're real tags: they show in Tags and in search (`#chat-attachment`, `tag:chat-attachment`), and they work in filters and references. They just look quieter than your own tags:
- an outlined chip in a muted colour, with a small ✦;
- a tooltip saying why it's there ("Added automatically: sent in chat Family on 12 Dec").

### The starting set

| Tag | Put on | When |
|---|---|---|
| `chat-attachment` | files | sent or received in a chat, or saved into Files from one |
| `email-attachment` | files | attached to mail you sent from Files, or saved into Files from a received mail |
| `voice-note` | files | voice messages recorded in chat |
| `photo` / `screenshot` / `video` / `document` | files | by file type; a photo has camera details, a screenshot doesn't |
| `shared` | files, lists, polls | while it has a share link or other people can open it |
| `shared-with-me` | files, lists, polls | someone else's item you can open |
| `large` | files | over 100 MB |
| `from-chat` | lists, polls, meetings | made in a chat or linked to one |
| `assigned-to-me` | list lines | you're on the line's people |
| `mentions-me` | mail, lines, polls | you're @mentioned |
| `overdue` / `due-this-week` | list lines | from the due time; updated as time passes and lines are done |
| `newsletter` | mail | it has mailing-list headers (`List-Unsubscribe` / `List-Id`) |
| `invite` | mail | it carries a calendar invitation |
| `booking` | events | booked through a booking page |

Every tag records where it came from, so a file's peek shows "From chat Family" or "Saved from >>invoice-march" as a chip. This uses the same "Linked from" as the references.

### Your control

- **Profile → Tags → Automatic tags** lists each tag with:
  - what it means;
  - how many items have it;
  - an on/off switch.

  Off removes it from everything, with Undo, and stops new ones. On again puts it back on past items too.
- **Removing it from one item by hand** keeps it off that item. The item's menu offers "Put the automatic tag back".
- **"Hide automatic tags"** keeps them out of sight on items. They still work in search and Tags.
- **Changing colour:** you can recolour an automatic tag, but not rename or delete it.
- **The admin** can turn any automatic tag off for everyone. That's useful for heavy ones like `duplicate` (see "More rules later").

### Rules that never bend
- **Automatic tags never give access.** They can't have people or groups, so tagging something `shared` can never share it further.
- **Each person's automatic tags are their own.** The same file can be a `chat-attachment` for both sender and receiver, but each sees only their own tags.
- **Your own tags are separate:** if you already have a tag called `chat-attachment`, it stays yours and stays separate. The automatic one carries the ✦.

### Edge cases
- **Two kinds of automatic tag:**
  - **History tags** stay once true: `chat-attachment`, `email-attachment`, `from-chat`, `booking`. Deleting the chat message keeps the tag, and the origin chip says "Message deleted".
  - **State tags** follow the current state: `shared`, `overdue`, `large`, `assigned-to-me`. Stopping a share, finishing a line or being taken off it removes them at once.
- **Files moved or renamed in Aird** keep their tags, through the same update that keeps references working.
- **A deleted file** loses its tags.
- **A copy of a file** gets only type tags (`photo`, `document`, and so on), not history tags. A copy wasn't itself sent in a chat.
- **Mail:** automatic tags on mail are stored like your mail tags, as mail keywords (`$aird-newsletter`). Outlook, phone mail apps and Apple Mail ignore them; Thunderbird may list them as tags.
- **Past items:** when this goes live, a background job tags past items slowly, so the server stays quick:
  - chat attachments: the full history, because chat records every attachment;
  - email attachments: only files still in "Mail attachments". Aird didn't record a saved file's origin before, so from now on it does;
  - files attached to sent mail: from now on only.
- **Speed:** tags are added when things happen (upload, save, send, share), not by scanning. Only the time-based `overdue` and `due-this-week` are checked on a schedule, every hour.
- **Names on screen:** each automatic tag has a translated name in each language, but search always uses its fixed key (`chat-attachment`).

### More rules later
Each automatic tag is one entry in a rules table: its key, what it applies to, what triggers it, and how past items are found. Adding a new one is a small change.

Good next ones, not in this release:
- `duplicate` (same contents as another of your files; needs content hashing);
- `from-phone` (uploaded from the Aird app);
- `receipt` (needs reading the text, so it's left out to avoid guessing wrong).

Your own rules ("when a file lands in /Receipts, tag it #tax-2026"; "mail from @school.edu → #school") would reuse the same table. Mail can already use Stalwart's own filtering rules for its part.

## Who can open what

1. **A reference alone never gives access.** Someone who can't open the item sees the chip and the title the writer put there, with "Only Ravi can open this".
2. **People:** they're notified only if they can open the place where they're mentioned: the chat, mail, list or poll.
3. **Lists, polls and meetings referenced somewhere others can see:**
   - People there who can't open the item get "Give people here access?". Yes adds them, the same way sharing does today.
   - In a chat, the existing chat access rules apply: people in the chat, and with the switch on, people who join later.
4. **Your own email, event or file referenced somewhere others can see:** the picker asks "Let people here see it?".
   - **Yes:**
     - they get a read-only view: one email with its attachments, an event's details, or a file to view and download;
     - it follows the place: the list's people, the chat's members, the mail's recipients inside Aird;
     - removing the reference takes it back.
   - **No:** only you can open it.
5. **An email to someone outside Aird:** see "Mail: chips outside Aird are links" above.

## @mentions (people)

- **Chat:**
  - mentions show as names;
  - a mention of you stands out;
  - mentions notify even in muted chats, as they do today.
- **Lists:**
  - `@` in a line or its notes adds the person to that line's people: they can open the list and edit the line, and the line shows on their calendar when it has a due time;
  - they get "Ravi mentioned you in Groceries: Buy milk";
  - if the mention is removed within a minute, or the line is deleted, an unread notification is taken back.
- **Polls:** `@` in the question notifies the person.
- **Mail:**
  - picking someone adds them to To, as today;
  - Aird marks the mail so the person sees an `@` in their message list and a "Mentions me" filter;
  - their new-mail alert says "Ravi mentioned you".
- **Everywhere:**
  - mentions go to Notifications → Mentions, where the existing settings and quiet hours apply;
  - only newly added names notify;
  - mentioning yourself does nothing.

## Where you can type references

- the chat message box;
- the mail composer;
- list lines and their notes;
- the poll question;
- meeting and event descriptions.

Chips also show wherever that text is shown: chat bubbles, received mail, lines, polls and Notifications.

## How it's built

- **Server:**
  - a reference registry: short name → kind, item, owner, title;
  - a "linked from" table filled as text is saved. Chat is end-to-end encrypted, so for chat the browser sends the references with the message, as it sends mentions today;
  - shared read-only views for personal items, with access following the place;
  - mention notifications for lists, polls and mail.
- **Web:**
  - one chip, one peek and one large viewer in the shared kit;
  - each section registers its kinds: sign, search, peek, full view;
  - one suggestion list for every text box.

  Mail, events and contacts are read in your browser, as they are now; the server only stores the short name and any shared view.
- **Android:**
  - the server sends notifications to the current app;
  - the app's chips, peek and suggestions go in a brief, `docs/references-android.md`.

## Not in this

- references inside the contents of files in Files;
- Blinks;
- the Android app's code (it gets a brief).

## Tests and deploy

- **Tests:**
  - server tests for short names, old-sign fallbacks, each access rule, take-backs and "linked from";
  - web tests for each sign's suggestions, the Enter rule, chips, peeks, the large viewer and "Let people here see it?";
  - tests for every edge case above, each named after it;
  - tests for each automatic tag: adding, opting out, hand removal sticking, history and state tags, past-items job, never giving access;
  - mail tests for the HTML and plain-text links, turning received links back into chips, and the `/r/` page for each of its three cases;
  - a check that the sent mail looks right in Gmail and Outlook on the web, using a test mailbox of yours;
  - screen recordings at phone and desktop sizes of the peek, "Open large" and closing, also with reduce motion on;
  - `npm run web:check` and both Python suites.
- **Deploy:**
  - back up;
  - publish the web build and restart;
  - check the logs;
  - screenshots at phone and desktop sizes.
- **Other sessions:** the chat composer currently has another session's unsaved change. I'll check with that session before editing the file.
