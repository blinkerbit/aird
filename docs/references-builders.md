# References: what the foundation builders actually built (read with references-api.md)

Wave 1 is done:
- A built the server in `aird/next/refs`.
- B built the shared web pieces in `web/src/lib/refs`, `web/src/kit/ref` and `web/src/apps/refs`.
- C built the tags work in `aird/next/tags/groups.py` and `auto.py`, plus the Tags, Profile and Admin pages.

Where this file and `references-api.md` differ, this file is right.

## Server (A): `aird.next.refs.*`

Every function takes a collab DB connection; tables are created on first use.
- **registry**
  - `mint(conn,*,kind,target_id,account_id=None,owner,title)`. Groups and lines share one name, with owner `''`.
  - `lookup(conn,kind,name)`
  - `name_for(conn,kind,target_id,owner='')`: never mints.
  - `rename_target(conn,kind,old_id,new_id,*,owner=None)`: also moves everything under a folder, and the paths in file shares.
  - `retitle(conn,kind,target_id,title,*,owner=None)`
- **resolve**
  - `resolve(conn,viewer,tokens)` gives one answer per token, at most 200.
  - Each answer has `{kind,name,state,canOpen,title,owner,entity,live,shareId?}`, plus:
    - `via`: the old sign's kind when the server fell back (`#`→list, `$$`→poll, `@`→contact);
    - `off`: `lists`, `polls` or `meet` when that section is off for the viewer.
  - A hidden token gets a title only when the viewer can open a place that references it.
  - Also exported: `resolve_one`, `exists`, `plain_text` (text with tokens turned into titles, for push text and previews), `ref_url`.
- **uses**
  - `set_uses(conn,*,place_kind,place_id,place_title,author,audience=None,text_or_tokens)` returns `{added,removed}`.
    - **`author` is required**; without it nothing is recorded.
    - Only references the author can open are recorded.
    - A chat place id is `cid/mid`.
  - `linked_from(conn,viewer,kind,name)`
  - `place_removed(conn,place_kind,place_id)`, `seen_by`, `authors_of`.
- **mentions**
  - `on_text(conn,*,author,place_kind,place_id,place_title,url,before,after,may_view,excerpt,kind_title)` notifies people and groups newly added in `after` (60-second take-back) and returns who was told.
  - `on_removed(conn,place_kind,place_id)` takes notifications back, and drops the place's uses and shares.
- **shares**: `create(conn,*,owner,kind,name,place_kind,place_id,snapshot=None,check_place=True)`, `store_file`, `delete`, `drop_place`, `may_see`, `for_viewer`.
- **places**: `register_place(kind, Place(may_view, describe))` lets a section give better titles and links for its places, and say who may see them.
- **HTTP**
  - `POST /api/refs/resolve|names|uses|shares|access`
  - `GET /api/refs/linked`
  - `GET|DELETE /api/refs/shares/<id>`; `PUT|GET …/files/<n>`
  - `POST /api/refs/access/<id> {allow, snapshot?}`: 409 `snapshot_needed` for a personal item never shared before.
  - `/r/<word>/<name>[/<line>]`
  - Live topic `refs`.
  - Flag `references`, default on.

## Tags (C): `aird.next.tags.groups` and `aird.next.tags.auto`

Group ids are `chat:<cid>`, `tag:<id>` or `org:<pk>`.
- **groups**
  - `members(conn,gid,*,via=None)`, `groups_of`, `tag_ids_for`, `includes`.
  - `info(conn,gid,viewer)` gives `{id,kind,name,members,state ok|paused|gone,people?}`.
  - `search(conn,user,q)`, `may_add`.
  - `set_people_groups(conn,kind,item_id,actor,gids,except_names=None)`, where kind is `list|poll|line`. It **does not commit**.
  - `people_groups`, `people_except`, `people_group_grants(conn,kind,item_id,user)`, `line_grants_in_list`, `people_item_ids(conn,kind,user)`.
  - `forget_item(conn,kind,item_id)`
  - `chat_changed(conn,cid)`. A sweep job catches up within a minute anyway.
  - `GroupError(field)`, raised for `groups`, `loop`, `depth` or `except`.
  - HTTP: `GET /api/refs/groups?q=` and `GET /api/next/tags/groups/<gid>`.
- **auto**
  - `apply(conn,user,key,kind,resource_key,origin=None)`, `remove`, `moved(conn,user,kind,old,new)`, `deleted`, `copied(conn,user,src,dst)`, `file_changed(conn,user,rel,abs_path=None)`. **None of these raise**, and each commits only work it started.
  - `state_tags_for(conn,user,kind,keys)` returns `{key:[rule keys]}`, covering both stored and worked-out tags. Call it once per listing.
  - `hidden(conn,user)`, `active(conn,user,key)`, `mail_keyword(key)` gives `"$aird-<key>"`.
  - **Origin format:** `{"kind":"chat.conversation"|"mail.email"|"booking.booking","id","title","url","messageId"?,"accountId"?}`
  - Tag items API:
    - `/api/next/tags/<id>/items`: `DELETE` takes the tag off one item by hand; `POST` puts it back.
    - `GET /api/next/tags/auto/item?kind=&key=`
  - `/api/user-tags` **no longer lists automatic tags.** A section showing them must call `state_tags_for` and draw the outlined ✦ chip, using the class from `web/src/apps/tags/tags.css`. Check `tags/ui/auto.tsx` for a reusable component.

### Hooks C asks each section builder to add

**D (lists, polls)**
- Add `groups.people_group_grants` to:
  - `lists_db._user_may_edit_items`;
  - `polls_db._user_may_vote`;
  - every other access check C didn't touch.
- Add `groups.people_item_ids` to the listings: `aird/next/lists/records` (`may_view`, the visible lists) and the polls `records.may_view` and `visible_rows`.
- Call `groups.forget_item` when an item is deleted.
- People fields use `set_people_groups`, `people_groups` and `people_except`.

**E (mail)**
- Attachment saved into Files: `auto.apply(conn,user,"email-attachment","file",rel,origin)`.
- A file from Files attached and sent: the same call, with the sender as `user`.
- newsletter, invite and mentions-me:
  - set the keyword `auto.mail_keyword(key)` only when `auto.active(conn,user,key)`;
  - also call `apply(conn,user,key,"mail",f"{accountId}/{emailId}",origin)`.

**F (chat)**
- A file from Files sent into a chat: `apply(conn,sender,"chat-attachment","file",owner_rel,origin)`. Also `voice-note` when `is_voice_filename`.
- A receiver saves an attachment into Files: apply the same tags to `saved_rel`.
- `link_ref`: `apply(conn,owner,"from-chat","list"|"poll"|"meet",id,origin)`.
- Membership changes (add, accept, remove, delete): `groups.chat_changed(conn,cid)`.

**G (files, calendar, booking)**
- upload or write: `auto.file_changed`;
- rename or move: `auto.moved(...,"file",old,new)` and `refs.registry.rename_target("file",old,new,owner=user)`;
- delete: `auto.deleted`;
- copy: `auto.copied`;
- new booking: `apply(conn,owner,"booking","event",event_id,origin)`.

## Web (B): import from `'@kit/ref'` (it registers `RefChip`) and `web/src/lib/refs/*`

**Contracts**
- `web/src/contracts/refs.ts` follows the contract, plus:
  - `RefKindExtras {needsAccess?, share?, snapshot?, shareFiles?}`;
  - `RefPlace {kind,id,title?,people(),canShare?(option),onAnswer?(answer)}`;
  - `ResolvedRef.via` and `ResolvedRef.off`.
- `SectionManifest.refs?: () => Promise<readonly RefKindDef[]>`, loaded only for sections the person may use.

**`lib/refs/parse`**
- `findTokens(text,max=50)` returns `{kind,name,start,end,raw}`.
- `triggerAt(text,caret)` returns `{kind,sign,query,start,end,prefixed}`, plus `list` for a line trigger. Line search gets the text `'<list slug>/<query>'`.
- Also: `splitRefs`, `tokenText`, `refKey`, `escapeSigns`, `tagTokenName(display)`.
- Short names are lower-case only. Old chat forms (`#list:x`) are not tokens; chat keeps rendering those itself.

**`lib/refs/resolve`**: `useResolvedRef(token)`, `ensureResolved`, `resolveNow`, `invalidateRefs(kind?)` (call it from your own live topics), `primeRefs`.

**`lib/refs/registry`**: `kindDef`, `registerRefKinds(defs)` (registered kinds win over a section's), `mintName(option)`.

**`lib/refs/api`**
- `nameFor`, `serverName(option)` (use it as a personal kind's `name`).
- `setUses(place,tokens,audience?)`, `shareRef`, `unshareRef`, `fetchShare`, `shareFileUrl`.
- `searchGroups(q)`, `askAccess`, `answerAccess`, `linkedFrom`, `copyReference(token,title)`.
- `refPath`, `refKindOf(entityKind)`, `REF_ENTITY`.

**`lib/refs/mail`**
- Sending: `linkRefsInHtml(html, lookup, origin)`, `linkRefsInText`, `toMailHtml`, `toMailText`, `PILL_STYLE`.
- Reading: `fromMailHtml(html, origins)` returns `{href,url,text,token?,entity?}`. It unwraps Safe Links and Google redirects. An `entity` result still needs `nameFor` before it can show as a chip.

**`lib/refs/frecency`**: `noteUse`, `rankOptions`.

**Text with chips**: `RefText({text,class,plain})` and `refRuns(text,{keyBase,plain?,chip?})`. Chat calls `refRuns` inside each text node of its rich text.

**`'@kit/ref'` components**
- `<RefChip token onRemove? settle? inert? size? />`
- `openRefViewer(item, el)`
- `useRefInput(textareaRef,{kinds?,onPicked?,place?,signBar?,picker?,disabled?})` returns `{ui,open,trigger,openPicker,insertSign,insertToken}`.
  - Render `{refs.ui}` next to the textarea.
  - An Enter that picks is consumed in the capture phase, before your send handler sees it.
- `useRefSuggest({trigger,anchor,onPick,composing})` is the headless version, for rich editors (chat, the mail composer).
- Also: `RefSuggestList`, `RefPicker`, `SignBar`, `accessQuestions(place, option, token)`, `caretAnchor`.

**`/r/:word/:name+`** is served by `web/src/apps/refs`. It shows the kind's `view`, or its `peek` as a page.

**Kind definitions**
- Each section adds `refs: () => import('./refs').then((m) => m.default)` to its `manifest.ts` and writes `refs.ts`.
- `search('')` should return recent or common items.
- For "Give people here access?", give the kind `needsAccess` and `share`.
- For "Let people here see it?", give the kind `snapshot` (and `shareFiles` if it needs them).
- The test-only fake kind in `web/src/kit/ref/testing.tsx` shows a full example.
