# Planner: line cards in chats, the digest email, a narrow Planner tile

Three loose ends of the Planner, built after staging.

## 1. Send a task to a chat (line cards)

A task's menu in a list (Planner flag on, Chat on) has **Send to chat**. It opens the same picker as
"Add to chat" for a whole list and posts a card of that one line, `{kind: 'line', id: <itemId>}`, through
`POST /api/chat/conversations/<cid>/cards`.

Rules:

- **No access.** A line card is never linked to the chat (`collab=None`, so no `collab_conv_refs` row and
  no `chat_access.on_link`). Nobody in the chat can open the list because of it.
- **Who may post:** someone who may view the list; only checkbox lines (400 "Only tasks can be sent");
  403 for a missing or unseen line. With the Planner off for the sender, or Lists off, the kind is unknown (400).
- **Who may tick:** `line_cards.may_tick`: may edit the line, or (task roles on) is an assignee who may act
  on the list. The tick goes through the Planner's own route, which checks the same again.
- **Words:** a plain chat and plain list: the server names the card from the line (first line, at most 200
  characters). An end-to-end chat: the card must come sealed (v2 `e2e`, 422 otherwise); the server keeps
  `title: ''` and only `{done}`. An end-to-end list into a plain chat: `title: ''` (the picker says the
  words stay out); the card reads "A task", and people who may open the list open the words on their device.
- **Live state:** `GET /api/chat/conversations/<cid>/refs` gains `lines`: per line card,
  `{id, done, task, canChange}`, `{id, gone: true}` once deleted, plus `listId` and the sealed `text` for
  people who may open an end-to-end list. On a list change, chat members who can't see the list get
  `chat_refs_changed` for the chats holding a card of one of its lines (no list id in it); viewers already
  get `collab_update`. Either reloads the chat's refs, and the card follows.
- The chat list preview says "Task: <title>".

Server: `aird/plugins/collab/line_cards.py` (new), `aird/plugins/collab/schema.py` (table
`collab_line_cards`), `aird/plugins/chat/handlers.py`, `aird/plugins/chat/collab_refs_http.py`,
`aird/plugins/collab/live.py`, `aird/plugins/chat/service.py`.
Web: `web/src/apps/lists/ui/outline/menu.ts`, `web/src/apps/lists/ui/Outline.tsx`,
`web/src/apps/lists/ui/ChatShare.tsx` (`sendLineToChat`), `web/src/apps/lists/e2ee/chat.ts`,
`web/src/apps/lists/i18n/en.json`, `web/src/apps/chat/data/{types,api,refs}.ts`,
`web/src/apps/chat/ui/MessageBubble.tsx` (LineCard: tick only with `canChange`, else a done mark and
"View only"; "This task was removed."), `web/src/apps/chat/i18n/en.json`.

## 2. The digest email

`aird/next/planner/digest.py` now sends text and HTML (`send_system(..., html_body=...)`; `send.py`
unchanged). Both: Overdue first, then Due today, each task with its time in the person's zone ("16:00";
"Mon 21 Dec, 10:00" for an overdue one; no time for a date-only task), the list's name, and an absolute
link to `/planner` from the public base URL. Everything in the HTML is escaped. Encrypted lists: counts only.

## 3. A narrow Planner tile

`web/src/apps/planner/planner.css`: a container query on the Planner's own width (below 56rem) folds the
rail away behind a button above the pane; pressed, the rail slides over the pane with a shade. Escape, the
shade, or opening something folds it again; focus goes into the rail and back to the button.
`PlannerScreen.tsx`, `ui/PlannerRail.tsx` (an `id`). Lists: `web/src/apps/lists/lists.css` (a container
query on the open list: tools wrap, the Activity panel lies over the list, board columns snap) and
`ui/who/ActivityPanel.tsx` (a jump closes the panel when it covers the list). Phones are as before.

## Tests

- `tests/test_chat_line_cards.py` (8), `tests/next/planner/test_digest.py` (14),
  `tests/next/planner/test_digest_mail.py` (2: a fake SMTP server on 127.0.0.1 with STARTTLS and AUTH).
- Python: line cards + `tests/next/planner` + `tests/next/lists`: 189 passed. Chat/collab/refs
  (`test_chat_e2ee`, `test_collab_live_links`, `test_collab_plugins`, `test_chat_plugin`, `tests/next/refs`): 426 passed.
- Web: `chat-line.test.tsx` (4), `planner/narrow.test.tsx` (3), `MessageBubble.planner.test.tsx` (now 9),
  `outline/menu.test.ts` (now 5); with the chat, lists and planner screens' tests: 184 passed.
  `tsc` clean; eslint clean on the changed files.

## Not done / needs from others

- The rail button uses the existing "Planner" string; a clearer one ("Show lists") belongs in
  `web/src/apps/planner/i18n/en.json` (not mine).
- `docs/planner-api.md`: the lead adds the `line` card kind, the refs' `lines`, and the HTML digest.
  `wire.schema.json` needs nothing (chat's routes aren't in it).
- Not tried on staging: the container queries, and a line card between two real browsers.

## Risks

- A list change now also looks up the chats holding cards of its lines (one indexed query per change).
- jsdom runs no container queries: the narrow layout is covered by CSS review only.
