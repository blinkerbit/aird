# Lists and polls in chats: access API

The contract between the server and the web and Android apps for [chat-list-access-plan.md](chat-list-access-plan.md).

## Access values

Each list or poll linked into a chat has one of these access values, as the chat sees it:

| `access`    | Meaning | Icon |
|-------------|---------|------|
| `chat`      | Private. The people in this chat when it was shared (or when the switch was turned off) can open it. | lock |
| `chat-live` | Private. Whoever is in this group now can open it: people who join get access, people who leave lose it. Groups only. | users |
| `people`    | Private, shared with particular people but not through this chat (a direct chat showing a list you're both on). | lock |
| `public`    | Anyone signed in to Aird who has the link. | globe |

In every case, the owner and anyone invited one by one keep access.

## Chat refs

`GET /api/chat/conversations/<cid>/refs` → `{refs: ChatRef[]}`. Each ref gains these fields:

```jsonc
{
  "kind": "list",          // or "poll" / "meet"; meet refs don't get the fields below
  "id": "…",
  "title": "…",
  // … existing fields …
  "access": "chat",        // chat | chat-live | people | public
  "follow": false,         // true only with access "chat-live"
  "group": true,           // this conversation is a group (the switch applies only to groups)
  "canChange": true,       // the viewer may change follow, or make a public item chat-only
  "members": 5             // accepted people in this conversation
}
```

`POST /api/chat/conversations/<cid>/refs` accepts `{kind, id | slug, follow?: boolean}`.
- A list or poll you created in the last 2 minutes, public and with nobody invited, becomes **private** when it's linked: it counts as made in this chat.
- A private item gives this chat's people access. With `follow: true` in a group, the group carries the access instead (`chat-live`).
- An existing public item stays public.
- The response's `ref` carries the same new fields.

`DELETE /api/chat/conversations/<cid>/refs` (unchanged body `{refs:[{kind,id}]}`) also takes away the access this chat gave: the people it added, or the group's live access. The owner and people invited one by one keep theirs.

## The switch

`GET /api/chat/conversations/<cid>/refs/<kind>/<id>/access` → `Access`

`PATCH /api/chat/conversations/<cid>/refs/<kind>/<id>/access` with `{follow?: boolean, chatOnly?: true}` → `Access`
- `follow: true`: people who join later get access. The group carries the access, and the people this chat had added stop being held one by one.
- `follow: false`: the people in the group now keep access, and nobody who joins later gets it.
- `chatOnly: true`: a public item becomes private to this chat (with `follow` if it's also given, otherwise off).

```jsonc
// Access
{ "kind": "list", "id": "…", "access": "chat-live", "follow": true, "group": true, "canChange": true, "members": 5 }
```

`members` is the number of accepted people in the conversation.

**Errors** come back as `{error}`:
- 403: you aren't in the chat, or you may not change it. The owner may; for a list, so may someone who's allowed to forward it.
- 404: the item isn't linked to this chat.
- 400: a bad body, or `follow` in a direct chat.

## Lists engine record (`/api/next/lists`, Lists section)

Each list record gains `chats`:

```jsonc
"chats": [
  {
    "conversationId": "…",
    "title": "Family",       // the chat's name as the viewer sees it; "" when the viewer isn't in it
    "kind": "group",         // group | dm
    "members": 5,            // accepted members; 0 when the viewer isn't in the chat
    "follow": true,
    "people": ["asha"],      // the people this chat added to the list (follow off); [] with follow on
    "canChange": true,
    "mine": true             // the viewer is in this chat
  }
]
```

- **Who's shown one by one:** people invited one by one are `participants` minus every chat's `people`.
- **Saving the list's people:** when the Lists page saves `participants`, the server keeps every chat's `people` whether or not they're sent. Send only the people invited one by one.
- **The switch and removing a chat:** turning `follow` on or off from Lists uses the `PATCH …/access` endpoint above, with `conversationId`. Removing a chat from a list uses the refs `DELETE` above.

## Polls engine record (`/api/next/polls`)

Poll records gain the same `chats` array. Saving `people` keeps each chat's `people` the same way.

## Alerts

List alerts, Notifications items and unread counts go only to people who can open the list or poll. A chat member who can't open it gets nothing.
