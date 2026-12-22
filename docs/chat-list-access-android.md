# Android: lists and polls in chats are private to the chat

For the Android session. The server side is live; this brief is what the app should change to match the web. Full contract: [chat-list-access-api.md](chat-list-access-api.md). Plan: [chat-list-access-plan.md](chat-list-access-plan.md).

## What changed under you (no app change needed)

- **Lists and polls made from a chat are now private to that chat.** The app makes a list (`POST /api/lists`) or poll and then links it into the chat (`POST /api/chat/conversations/<cid>/refs`). When it links:
  - an item you created in the last 2 minutes, still public and with nobody invited, becomes **private**;
  - the chat's accepted members get access: in a direct chat the other person, in a group the people there now.
  - Today's app gets this without an update.
- **Removing an item from a chat** (`DELETE …/refs`) also takes away the access that chat gave. People invited one by one, and the owner, keep theirs.
- **Saving a list's or poll's people** (old `PUT /api/lists/<id>` or the new engine) keeps the people a chat gave access to, even if the app doesn't send them. Send only the people invited one by one.

## What to build

1. **Make it private from the start.** Send `visibility: "private"` when creating a list or poll from a chat, so it never exists as public, not even for a moment.
2. **Access on the chat's items.** Each list or poll in `GET …/refs` now has `access` (`chat` | `chat-live` | `people` | `public`), `follow`, `group` and `canChange`. Show an icon on the chip or row:
   - lock for `chat` and `people`;
   - group for `chat-live`;
   - globe for `public`.
   Under the item's title on the chat card, show one line in the same words:
   - "People in this chat";
   - "Everyone in this group, now and later";
   - "Shared with particular people";
   - "Anyone in Aird with the link".
3. **The switch (groups, when `canChange`).** "Include people who join later": `PATCH /api/chat/conversations/<cid>/refs/<kind>/<id>/access` with `{"follow": true|false}`. Add one line of help: "People who leave lose access, unless they were invited on their own." For a public item, offer "Only people in this chat": `{"chatOnly": true}`. The response is the new `Access`; on an error, restore the switch and show the `error`.
4. **After making a list or poll in a group**, show a snackbar "Shared with the N people here" with the action "Include people who join later" (it sends the PATCH with `follow: true`).
5. **The list's and poll's own screens.** Records from `/api/next/lists` and `/api/next/polls` have `chats` (title, kind, members, follow, people, canChange, mine).
   - Show each chat as one row with its switch and a remove (the refs `DELETE`).
   - List the people invited one by one as `participants` minus every chat's `people`.

## How to test

Use two test accounts in a group, plus a third you add to the group later.
1. Make a list in the group: the other member can open it; the third account can't, even with the link.
2. Turn on "Include people who join later", add the third account and accept the invite: it can open the list. Remove them from the group: they can't.
3. Remove the list from the chat: the group's people lose access; anyone invited one by one keeps it.
