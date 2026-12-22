# References: the contract every part builds to

The product plan is `docs/references-plan.md`: what people see, every edge case, the automatic tags. This file is the technical contract the builders share, so their parts fit together. When this file and the plan differ, the plan wins on behaviour and this file wins on names and shapes.

## 1. Kinds, signs, tokens

| RefKind | Sign | Word prefix | EntityKind | Name in the token |
|---|---|---|---|---|
| `person` | `@` | `person:` | `person` | Aird username (`[A-Za-z0-9_.-]+`, trailing dots stripped) |
| `group` | `@@` | `group:` | `group` (new) | short name from the registry |
| `tag` | `#` | `tag:` | `tags.tag` | the tag's name, lower-cased, spaces as `-` |
| `list` | `$$` | `list:` | `lists.list` | the list's slug (`collab_lists.slug`) |
| `line` | `$$` | `line:` | `lists.item` | the list slug, then `/`, then the registry short name of the line |
| `poll` | `%%` | `poll:` | `polls.poll` | the poll's slug |
| `meet` | `//` | `meet:` | `meet.room` | the meeting's slug |
| `mail` | `>>` | `mail:` | `mail.email` | short name from the registry |
| `event` | `!!` | `event:` | `calendar.event` | short name from the registry |
| `file` | `~/` | `file:` | `files.path` | short name from the registry |
| `contact` | `@` | `contact:` | `contacts.card` | short name from the registry. The suggestions mix contacts in with people |

- **Add `group` to `EntityKind`** in `aird/next/contracts/wire.schema.json`, and regenerate with `node scripts/gen-web.mjs`.
- **A token** is the sign, then the name. A short name is `[a-z0-9][a-z0-9-]{0,60}`. A minted one is `slugify(title)` plus `-` plus 4 random hex characters, using `aird.plugins.collab.slugs`.
- **A sign counts only at the start of a word:** at the start of the text, or after whitespace or one of `([{"'`. It never counts inside:
  - a URL (`scheme://…`, `www.`);
  - an email address;
  - `` `code` `` or a code block;
  - a run of the same sign (`$$$`).

  Words ending in signs (`wow!!`, `US$$`) aren't tokens. Trailing `.,!?;:` is trimmed from a name. A backslash before a sign (`\$$`) keeps it as text, and the backslash is dropped when shown.
- **Old chat signs** (read only; never written again):
  - `#name`: a tag, else a list with that slug;
  - `$$name`: a list, else a poll with that slug.

  The server's resolver does this fallback, not each client.
- **Limit:** at most 50 tokens per text; any beyond that stay plain text.

## 2. Server: `aird/next/refs/` (new package)

Hooks:
- `routes()`, `ensure_schema(conn)` and `jobs()`, as described in `aird/next/__init__.py`;
- flag `references`, which defaults to ON. Add it to `aird/next/flags.py` like the others.

### Tables

These go in the collab DB, through `collab_conn()`:

```
ref_names(kind TEXT, name TEXT, target_id TEXT, account_id TEXT, owner TEXT, title TEXT,
          created_at INTEGER, PRIMARY KEY(kind, name))           -- minted short names
ref_uses(kind TEXT, name TEXT, place_kind TEXT, place_id TEXT, place_title TEXT,
         author TEXT, audience_json TEXT, at INTEGER,
         PRIMARY KEY(kind, name, place_kind, place_id))            -- "Linked from"
ref_shares(id TEXT PRIMARY KEY, kind TEXT, name TEXT, owner TEXT, place_kind TEXT,
           place_id TEXT, snapshot_json TEXT, blob_dir TEXT, bytes INTEGER, created_at INTEGER)
ref_access_requests(id TEXT PRIMARY KEY, kind TEXT, name TEXT, owner TEXT, requester TEXT,
                    state TEXT, created_at INTEGER)   -- pending|allowed|denied; 1 per requester/item/day
ref_mention_log(place_kind TEXT, place_id TEXT, username TEXT, notif_group TEXT, at INTEGER,
                PRIMARY KEY(place_kind, place_id, username))      -- for take-back within 60 s
ref_failures(ip TEXT, at INTEGER)                                  -- /r/ misses, for limiting
```

### Python API (other server code imports these)

- **`aird.next.refs.registry`:**
  - `mint(conn, *, kind, target_id, account_id, owner, title) -> str`. Returns the existing name when the same owner has already minted the same target.
  - `lookup(conn, kind, name) -> Row | None`.
  - `rename_target(conn, kind, old_id, new_id)`, used for file moves.
  - `retitle(conn, kind, target_id, title)`.
- **`aird.next.refs.resolve.resolve(conn, viewer, tokens: list[(kind, name)]) -> list[dict]`** returns, per token:

  ```
  {kind, name, state: 'ok'|'gone'|'hidden', canOpen: bool, title, owner,
   entity: {kind, id, accountId?, url} | None, live: {...} | None, shareId?: str}
  ```

  - `hidden` covers both "no such item" and "you can't open it". The two look the same, on purpose.
  - A hidden token keeps the title the writer gave it, but no entity.
  - For lists, polls, meetings, lines and tags it checks access with the existing rules:
    - `lists_db._user_may_view`;
    - `polls_db._user_may_view`;
    - meet access;
    - tag membership via `aird.next.tags.groups`.
  - For mail, events, files and contacts: the owner gets `canOpen: true`. Anyone else gets it only through a `ref_shares` row whose place they can see. Those people get `shareId`.
  - `live` holds what a chip shows: list `{done, total}`, poll `{closed}`, meet `{live: bool}`, event `{start}` (only when known).
- **`aird.next.refs.uses.set_uses(conn, *, place_kind, place_id, place_title, author, audience: list[str] | None, text_or_tokens)`** replaces the set for that place. When the last use of a shared personal item in a place goes, it removes that place's `ref_shares` row and its files.
  - `place_kind` is an EntityKind: `chat.conversation`, `lists.item`, `polls.poll`, `mail.email` or `calendar.event`.
  - `audience` lists the people for places the server can't check itself (mail recipients). Otherwise it's None.
- **`aird.next.refs.uses.linked_from(conn, viewer, kind, name) -> list[{place_kind, place_id, title, url}]`** returns only places the viewer can open.
- **`aird.next.refs.mentions.on_text(conn, *, author, place_kind, place_id, place_title, url, before, after, may_view, excerpt, kind_title)`** handles mentions:
  - it finds the `@person` and `@@group` tokens new in `after` compared with `before`, and expands groups with `aird.next.tags.groups.members`;
  - it skips the author and anyone `may_view(u)` rejects;
  - it calls `notifications.store.put(kind="mention", group=f"mention:{place_kind}:{place_id}", title=…, body=excerpt, url=url, actors=[author], many="{n} mentions")` and logs it in `ref_mention_log`;
  - tokens removed within 60 s cause `notifications.store.take_back` for those people;
  - `on_removed(conn, place_kind, place_id)` takes back every logged mention for a deleted place.
- **`aird.next.refs.tokens`** has the same parser rules as the web (§1): `find(text) -> list[(kind, name)]`. Python and TS share a test fixture, `tests/fixtures/ref_tokens.json`.

### HTTP

All of it is JSON with XSRF, like `NextJsonHandler`.

```
POST /api/refs/resolve        {tokens:[{kind,name}]}              -> {items:[…as above]}   (≤ 200)
POST /api/refs/names          {kind, id, accountId?, title}       -> {kind, name, token}
GET  /api/refs/linked?kind=&name=                                 -> {places:[…]}
POST /api/refs/uses           {place:{kind,id,title}, audience?, tokens:[{kind,name}]} -> {ok}
        (only for places the server cannot read itself: chat messages, mail. The caller must be in the place.)
POST /api/refs/shares         {kind, name, place:{kind,id}, snapshot, files?:[…]} -> {id}
        (owner only. snapshot: mail {from,to,cc,date,subject,html(sanitised),text,attachments:[{name,size,type}]},
         event {title,start,end,timeZone,location,description,attendees}, file {path}. Attachments over 25 MB:
         {name,size,type,ownerOnly:true}. Bytes count against the owner's quota.)
GET  /api/refs/shares/<id>    -> snapshot (if the viewer may see the place)
GET  /api/refs/shares/<id>/files/<n>   -> the bytes
DELETE /api/refs/shares/<id>  (owner)
POST /api/refs/access         {kind, name}  -> {requested:true}    (notifies the owner: kind 'access.request')
POST /api/refs/access/<id>    {allow: bool} -> {ok}   (owner. For list/poll/meet it adds the person the
        existing way; for personal items it makes a ref_shares row with place {kind:'person', id:requester})
GET  /api/refs/groups?q=      -> {groups:[{id:'chat:<cid>'|'tag:<id>'|'org:<pk>', name, kind, members:int, token}]}
        (served by aird.next.tags.groups; only groups the caller is in)
GET  /r/<word>/<name>         (word = person|group|tag|list|line|poll|meet|mail|event|file|contact)
```

- **`/r/…` when signed in:** serves the new web app's page, and the web route `/r/:word/:name` shows it.
- **`/r/…` when signed out:** a tiny HTML page with `og:title` "An Aird <kind>" and no item details, which sends the person to sign in and back again.
- **Every GET has no side effects.** Misses are logged in `ref_failures`; after 30 misses in 10 minutes an IP gets 429.

## 3. Groups and tag access: `aird/next/tags/groups.py` (built by the Tags builder)

- `members(conn, group_id) -> set[str]`, where `group_id` is `chat:<cid>`, `tag:<id>` or `org:<pk>`. It counts only accepted chat members, resolves tags in tags at most 3 deep, and remembers org groups for 5 minutes.
- `groups_of(conn, username) -> set[str]` is every group the person is in. It's remembered for 5 seconds; org groups for 5 minutes.
- `tag_ids_for(conn, username) -> set[int]` is the access tags that include the person, directly or through a group. **Every place that today joins `user_tag_members` to decide access must use this instead:**
  - `aird/services/user_tag_access.py`;
  - `aird/plugins/collab/live.py`;
  - `aird/next/polls/records.py`;
  - `aird/next/blinks/audience.py`;
  - `aird/db/user_tags.py`;
  - `aird/next/tags/store.py`.
- Table `user_tag_groups(tag_id, group_id, PRIMARY KEY(tag_id, group_id))` and table `user_tag_except(tag_id, username)`.
- List, poll and line people can hold groups too, in `collab_people_groups(kind, item_id, group_id)` with kind `list|poll|line`. `lists_db._user_may_view`, `polls_db._user_may_view` and the line-people check gain "or one of my groups is there", which is cheap because `groups_of` is remembered.
- `chat_access` (lists and polls in a chat with "Include people who join later") stays as it is. It's the same rule, so leave it alone.

## 4. Automatic tags: `aird/next/tags/auto.py` (built by the Tags builder)

- **`RULES`:** a dict of key → `Rule(key, kinds, history: bool, label_key)`. The starting keys:
  - `chat-attachment`, `email-attachment`, `voice-note`;
  - `photo`, `screenshot`, `video`, `document`, `large`;
  - `shared`, `shared-with-me`;
  - `from-chat`, `assigned-to-me`, `mentions-me`;
  - `overdue`, `due-this-week`;
  - `newsletter`, `invite`, `booking`.
- **API that other builders call** (none of these ever raise):
  - `apply(conn, username, key, kind, resource_key, origin: dict | None = None)`, where `origin` is an EntityRef-like dict for "From chat Family";
  - `remove(conn, username, key, kind, resource_key)`;
  - `moved(conn, username, kind, old_key, new_key)`;
  - `deleted(conn, username, kind, resource_key)`.
- **Storage:**
  - `user_tags` gains a nullable column `system_key`. There is one row per person and key, made when first needed, with access `none`. People and groups are refused on it.
  - Links go in the existing `user_tag_links`.
  - `user_tag_auto(tag_id, kind, resource_key, origin_json, at)` holds origins.
  - `user_tag_auto_settings(username, key, off INTEGER)`.
  - `user_tag_auto_removed(username, key, kind, resource_key)` remembers when someone took a tag off one item by hand.
  - Admin-wide off: the setting `tags.auto.off` (a list of keys).
- **State tags** (`shared`, `shared-with-me`, `overdue`, `due-this-week`, `assigned-to-me`) may be worked out when read, not stored. They must still show on items and in the Tags view, and work in `tag:`/`#` search.
- **The past-items job** is `tags.auto.backfill`, behind flag `auto_tags`, default ON. It does a few hundred items a minute:
  - chat attachments from the chat records;
  - files in "Mail attachments";
  - file types;
  - large files.

## 5. Web

### Contract: `web/src/contracts/refs.ts` (new)

```ts
export type RefKind = 'person'|'group'|'tag'|'list'|'line'|'poll'|'meet'|'mail'|'event'|'file'|'contact';
export const SIGNS: Readonly<Record<RefKind, string>>;            // as §1
export const WORDS: Readonly<Record<RefKind, string>>;            // 'list', 'mail', …
export interface RefToken { readonly kind: RefKind; readonly name: string; }
export interface ResolvedRef extends RefToken {
  readonly state: 'ok'|'gone'|'hidden'; readonly canOpen: boolean; readonly title: string;
  readonly owner?: string; readonly entity?: EntityRef; readonly live?: Readonly<Record<string, unknown>>;
  readonly shareId?: string;
}
export interface RefOption { readonly kind: RefKind; readonly id: string; readonly accountId?: string;
  readonly title: string; readonly subtitle?: string; readonly icon?: IconName; readonly avatar?: PersonRef;
  readonly name?: string /* known short name or username */; readonly personal?: boolean /* mail/event/file */; }
export interface RefPeekProps { readonly item: ResolvedRef; readonly onOpenLarge: () => void; readonly compact?: boolean; }
export interface RefViewProps { readonly item: ResolvedRef; readonly onClose: () => void; }
export interface RefKindDef {
  readonly kind: RefKind; readonly icon: IconName; readonly label: MessageKey;
  search(text: string, opts: { limit: number; signal: AbortSignal }): Promise<readonly RefOption[]>;
  /** Short name for a picked option (registry mint for personal kinds; the slug/username otherwise). */
  name(option: RefOption): Promise<string>;
  peek: () => Promise<{ default: ComponentType<RefPeekProps> }>;
  view?: () => Promise<{ default: ComponentType<RefViewProps> }>;
  href(item: ResolvedRef): string;
}
```

`SectionManifest` (in `web/src/contracts/section.ts`) gains `refs?: () => Promise<readonly RefKindDef[]>`, loaded lazily like `search`.

### Shared code: `web/src/lib/refs/` (built by the web foundation builder)

- **`parse.ts`:**
  - `findTokens(text)` returns `[{kind, name, start, end, raw}]` by the §1 rules;
  - `triggerAt(text, caret)` returns `{kind|null(sign alone), query, start, end}`;
  - `escapeSigns(text)`.
- **`resolve.ts`:** `useResolved(tokens)` / `resolveNow(tokens)`.
  - It batches into one `/api/refs/resolve` per frame.
  - It keeps answers for 60 s per person.
  - It refreshes on live topic `refs` (the foundation adds it), and on the section's own live topics through `invalidateRefs(kind?)`.
- **`registry.ts`:**
  - `refKinds()` is every section's `RefKindDef`, for sections the person may use;
  - `kindDef(kind)`;
  - `mintName(option)`.
- **`text.tsx`:** `<RefText text={…} />` shows text with chips. It works with the existing rich text: `richText(…, { refs: true })` in chat, or used directly in lists and polls.
- **`mail.ts`:**
  - `toMailHtml(token, resolved, origin)` makes the pill `<a>` with inline styles, readable on light and dark;
  - `toMailText(...)`;
  - `fromMailHtml(html)` finds `/r/` links and plain Aird links, unwrapping Outlook Safe Links (`*.safelinks.protection.outlook.com/?url=`) and Google redirects (`google.com/url?q=`).
- **`frecency.ts`:** puts the person's most and most recently used items first, kept in the device setting `refs.recent`.

### Kit: `web/src/kit/ref/` (built by the web foundation builder)

- `RefChip` (hover, press, focus, live state, gone and hidden states);
- `RefPeek`: a Popover on desktop with hover intent (300 ms open, a grace period, and sliding between chips); a bottom sheet on phones, dragged down to close;
- `RefViewer`: the large view over the page, using `document.startViewTransition` where available and a scale-and-fade otherwise. Its host is mounted once by the shell;
- `RefSuggestList`: under the caret; Enter picks only once a query is typed or the arrows were used;
- `SignBar`: phones, over the keyboard;
- `useRefInput(textareaRef, { kinds?, onPicked? })`: any `<textarea>` gets suggestions, the sign bar, Ctrl/⌘+K, and the access questions.

All motion goes through `@kit/motion`.

### Access questions (in `useRefInput` and in chat and mail)

After a pick, the input calls the `place` the caller gave:
`{ kind, id, people: () => string[] (who can see it), canShare(option) }`.
- A list, poll or meeting that some of those people can't open, and that the picker may share, asks "Give people here access?".
- A personal item asks "Let people here see it?". Yes calls `POST /api/refs/shares` with a snapshot from the owning section's `snapshot(option)` helper, if it exports one.

### The `/r/:word/:name` page

The new section `web/src/apps/refs` resolves the item and shows its `view`, or else its peek, full page, with "Go to ‹section›". It also shows "Only X can open this" with "Ask for access", or "Deleted".

## 6. Who builds which files

Builders must not edit outside their own files. Anything needed elsewhere goes in their report.

| Builder | Owns |
|---|---|
| A. Server foundation | `aird/next/refs/**`, `aird/next/flags.py` (one flag), `aird/next/contracts/wire.schema.json` (`group` kind), `tests/next/refs/**`, `tests/fixtures/ref_tokens.json` |
| B. Web foundation | `web/src/contracts/refs.ts`, `web/src/contracts/section.ts` (the `refs` hook), `web/src/lib/refs/**`, `web/src/kit/ref/**`, `web/src/apps/refs/**`, shell mounting (`web/src/shell/**`, only for the viewer host and the `refs` loader), `scripts/web-sections.mjs` if a new section needs it |
| C. Tags | `aird/next/tags/**`, `aird/db/user_tags.py`, `aird/db/schema.py` (tag tables), `aird/services/user_tag_access.py`, `aird/next/blinks/audience.py`, the tag joins in `aird/plugins/collab/live.py` and `aird/next/polls/records.py`, the `_user_may_view` group checks in `lists_db.py` and `polls_db.py`, `web/src/apps/tags/**`, the Profile automatic-tags page, the admin switch |
| D. Lists and polls | the rest of `aird/plugins/collab/lists_db.py` and `polls_db.py`, `aird/next/lists/**`, `aird/next/polls/**` (except C's join), `web/src/apps/lists/**`, `web/src/apps/polls/**` |
| E. Mail | `aird/next/mail/**`, `aird/mail/**`, `web/src/apps/mail/**` |
| F. Chat | `aird/plugins/chat/**`, `web/src/apps/chat/**` (Composer.tsx carries yesterday's change, which is kept) |
| G. Files, Calendar, Contacts, Meetings, people | `aird/handlers/file_op_handlers.py` (rename, move and delete hooks only), `aird/next/files/**`, `web/src/apps/files/**`, `web/src/apps/calendar/**`, `web/src/apps/contacts/**`, `web/src/apps/meet/**`, `web/src/shell/people.ts` and the person card (the hub) |

Builders C to G call A's and C's Python APIs and B's web pieces. Each section's `manifest.ts` gains `refs: () => import('./refs').then(m => m.default)`. Each builder writes their own section's `refs.ts`.
