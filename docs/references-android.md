# References in the Aird Android app: brief

The web app and server now support references everywhere:
- a sign for each kind of thing;
- chips you can peek at and open;
- `@`/`@@` mentions;
- live groups in people fields;
- automatic tags.

This brief is what the app needs to match. Product rules: `docs/references-plan.md`. Server API: `docs/references-api.md` §2 and `docs/build-notes/references-builders.md`.

## What already works with no app update

- **Mention notifications** for lists, polls and mail come from the server, and access-request notifications arrive as pushes. Chat mentions work as before.
- **Access:** lists and polls shared through `@@` groups or chats open in the app, because the server decides access.
- **Old messages:** the app's existing `#name` / `$$name` chat tokens keep working. The server reads old forms the old way (`#name` is a tag, else the list; `$$name` is a list, else the poll).
- **Links:** `/r/…` links open in a browser.

## What the app should add

### 1. Tokens

- The signs are:

  | Kind | Sign |
  |---|---|
  | person | `@` |
  | group | `@@` |
  | tag | `#` |
  | list | `$$` |
  | poll | `%%` |
  | meeting | `//` |
  | email | `>>` |
  | event | `!!` |
  | file | `~/` |

- A line is `$$<list>/<line>`.
- Short names are lower-case: `[a-z0-9][a-z0-9-]{0,60}`. A person token is the username.
- A sign counts only at the start of a word. It never counts in URLs, email addresses, code or runs of the same sign. `\` before a sign keeps it as text. At most 50 tokens per text.
- Port the parser, then test it against `tests/fixtures/ref_tokens.json`: 92 cases, the same file the server and web are tested against.

### 2. Showing chips

- Wherever chat bubbles, list lines and poll questions show text, show tokens as chips: icon plus title. A person shows as `@Name`.
- Resolve the tokens on screen in one call:

  `POST /api/refs/resolve {tokens:[{kind,name}]}` returns `{items:[{state ok|gone|hidden, canOpen, title, entity, live, via?, off?}]}`

  Keep the answers for 60 s, and refresh on the live topic `refs`.
- `hidden` shows a lock and the title, if one came back. `gone` is greyed ("Deleted list").
- A mention of you stands out.

### 3. Peek and open

- Tapping a chip opens a bottom sheet with the item's summary and main action:

  | Kind | Main action |
  |---|---|
  | list | tick a line |
  | poll | vote |
  | meeting | join |
  | email | reply |
  | event | Yes/No |
  | file | download |
  | person | message or call |

- "Open" goes to the app's own screen.
- `GET /api/refs/linked?kind=&name=` lists where the item is referenced ("Linked from").
- "Ask for access": `POST /api/refs/access {kind,name}`.

### 4. Typing

- In the chat box, list lines, notes and poll questions, typing a sign shows suggestions.
- **Enter picks only after a name is typed or an item is highlighted.**
- Put a sign bar above the keyboard (`@ # $$ %% // >> !! ~/`) with a ➕ that opens a picker of every kind.
- Personal items (mail, events, files) get a short name from `POST /api/refs/names {kind,id,accountId?,title}`. When others can see the text, ask "Let people here see it?" and, on yes, call `POST /api/refs/shares`.
- For chat, report references after send, edit and delete with `POST /api/refs/uses {place:{kind:'chat.conversation', id, message}, tokens}`. Send `@@` tokens in the message's `mentions` so the server can tell the group.

### 5. People fields and groups

- Tag, list, poll and line people can hold `@@` groups:
  - `GET /api/refs/groups?q=` searches;
  - `GET /api/next/tags/groups/<gid>` gives details, with names only for members.
- When a group is picked, offer "Everyone in Family, now and later" or "Just the N people now".

### 6. Automatic tags

- Tags with a `system_key` are automatic. Show them as quieter chips: outlined, muted, with ✦.
- They can't be renamed, given people, or deleted.
- Removing one from a single item uses the tag item endpoints (see the Tags API docstring in `aird/next/tags/handlers.py`).

### 7. Links

- Add Android App Links for `https://<site>/r/*`, so links open in the app.
- The route is `/r/<word>/<name>[/<line>]`, where `word` is person, group, tag, list, line, poll, meet, mail, event, file or contact.

### 8. Jump to mentions

In a long chat, show an @ button with a count that steps through the messages that mention you.

## Order

1. Steps 1–3: you can see and open references.
2. Then 4: typing them.
3. Then 5–8.

Build on the VPS as before. Bump the app's version gate only once 1–3 ship.
