# Lists and polls in chats: only the chat's people, with an option for future group members

## What's wrong today

A list made from a chat (the composer's **List** button) is created as **public**. The chat only links it, so:
- anyone signed in to Aird who has the link can open and edit it;
- in a group, nobody is actually given access; it only works because the list is public.

Polls made from a chat work the same way.

Live data shows the problem is real but small. Linked into chats today:
- 4 public lists (5 lists are private);
- 3 public polls.

A private list shared into a chat gives access to the people in the chat **at that moment**. People who join later get nothing, and people who leave keep access.

## What it will do

**1. Made in a chat → only that chat.**
- A list or poll made from a chat starts **private**.
- **Direct chat:** you and the other person.
- **Group:** the people in the group now.
- Nobody else, even with the link.
- This applies to the web app, and to the current Android app too: the server makes the change itself, so old app versions are covered.

**2. A small switch for groups: "Include people who join later".**
- **On:** the group itself carries the access, like a tag whose members are the group.
  - Whoever joins the group can open the list once they've accepted the invite.
  - Whoever leaves or is removed loses access, unless they were also invited to the list on their own.
  - Access is checked against the group at the moment someone opens the list, so it can't fall out of step.
- **Off (the default):** the people in the group now get access, and nobody else.
  - Turning it off after it was on keeps access for the people in the group at that moment.
- **Who can change it:** the list's owner, or whoever shared it into the chat if the owner allows forwarding.
- **Polls:** the same switch, under the same rules.

**3. Taking it off a chat.**
- Removing the list from the chat (the × on its chip) removes the access that chat gave.
- People who were invited to the list on their own keep it.

**4. Sharing a list that's already public.**
- An existing public list stays public: the owner chose that.
- Its chip and card say so: 🌐 "Anyone in Aird with the link".
- The owner gets **"Only people in this chat"** to make it private to the chat in one tap.

**5. Alerts follow access.**
- Today, everyone in a linked chat counts as an audience for list alerts and Notifications, even someone who can't open the list.
- After this change, only people who can open it get list alerts, the Notifications item, or an unread count.

## Where you see and change it

**Chat**
- **After you make a list in a group:** a toast says "Shared with the 5 people here", with a **Include people who join later** button.
- **The list's chip above the composer** shows who has access:
  - 🔒 for this chat only;
  - 👥 for this group, now and later;
  - 🌐 for anyone with the link.
- **Tapping the chip's access icon** opens a small popover with the switch, and for a public list, "Only people in this chat".
- **The list card in the conversation** gets the same one-line access note under its title.

**Lists**
- **"Who can see" in the list's settings** shows each group chat as one row:
  - "Family · 5 people · group chat", with the switch and a remove button;
  - people invited one by one are listed under it, as now.
- **The meta line under the list title** says "Family group chat", not "Only you".

## Existing data (one-time fix)

The 4 public lists and 3 public polls that were linked into chats become **private** to the people now in those chats, with the switch off.
- I'll show you the list of items and chats before changing anything.
- The old public state goes into a backup table, so it can be undone.

## How it's built

**Server**
- **New table** `collab_chat_access`: kind, item id, conversation id, follow, the names this chat added, who set it, and when.
  - It covers lists and polls.
- **Linking into a chat** (`aird/plugins/collab/refs.py` `link_ref`, `aird/plugins/chat/collab_refs_http.py` POST):
  - Accepts `follow`.
  - A public list or poll the poster created in the last 2 minutes, with no one invited, is treated as made in this chat and becomes private. That covers the current Android app.
  - The names granted are recorded, so switching to "include people who join later" and removing the chat can undo exactly what the chat added.
- **Access checks:**
  - lists: `_user_may_view` and `_user_may_edit_items` in `lists_db.py`;
  - polls: the matching checks in `polls_db.py`;
  - each gets one more rule: you're an accepted member of a chat that has the switch on.
  - This is checked through chat's own membership (`chat_db`) for the few items that have the switch on, so other lists cost nothing extra.
- **The switch:** new `GET` and `PATCH /api/chat/conversations/<id>/refs/<kind>/<itemId>/access` in a new file, `aird/plugins/chat/ref_access_http.py`.
  - The refs list returns `access` (`chat`, `chat-live` or `public`) and `follow` for each item.
- **List details** get `chats`: [{conversationId, title, kind, members, follow, canChange}] for the Lists settings.
  - Only chats you're in are named; any others are just counted.
- **Alerts:** `list_activity.members` and `audience_names` drop chat members who can't open the item.

**Web**
- `web/src/apps/chat/data/collab.ts`: `quickList` and `quickPoll` create the item as private, and in groups show the toast.
- `web/src/apps/chat/ui/composer/Shelf.tsx`: the access icon and popover.
- `web/src/apps/chat/ui/MessageBubble.tsx`: the access line on the card.
- `web/src/apps/lists/ui/ListDialog.tsx`, `ListView.tsx` and the lists data: the group-chat rows and the meta line.

**Android:** a short brief (`docs/chat-list-access-android.md`) with the new fields and the switch endpoint.
- Lists made from a chat are already fixed on the server, so the app needs no change for that part.

**Note on files:** `refs.py` and `collab_refs_http.py` (and `aird/plugins/lists/handlers.py`, which this doesn't touch) carry another session's uncommitted change from 18 Dec, which posts a list as a card in a direct chat and shows shared lists in it. This builds on top of that and keeps it as it is. The chat composer (`Composer.tsx`, also another session's uncommitted change) is not touched.

## Checks

**Tests:**
- made from a chat → private, in a direct chat and in a group;
- old-app quick lists;
- the switch on: someone joins and can open it; someone leaves and can't;
- someone invited on their own keeps access;
- the switch off keeps the people there at that moment;
- removing it from the chat undoes only what that chat gave;
- the pending invite case;
- alerts only for people with access;
- polls, under the same rules.

**Then:**
- the full Python and web suites;
- deploy;
- a check in the browser at phone and desktop width.
