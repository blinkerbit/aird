# Aird's new web app

This folder is the rebuilt Aird frontend: Preact, Signals and strict TypeScript,
built with esbuild and styled with Tailwind v4 and daisyUI themes. It is Aird's
only UI: Chat, Files, Lists, Meet, Polls, Share, Tags, Search, Profile, Admin and
Help, plus Mail, Calendar, Contacts and Booking, which replaced Bulwark.

It is the only UI: the old server-rendered pages are gone. Without a build
(`npm run web:build`) the server answers the app's pages with a 503.

## Layout

| Folder | What it holds |
| --- | --- |
| `src/contracts/` | Types everyone agrees on. `wire.generated.ts` is generated from `aird/next/contracts/wire.schema.json`. |
| `src/kit/` | Shared components (buttons, menus, dialogs, pickers, virtual list, states). |
| `src/engine/` | The data engine: worker, cache, JMAP and Aird clients, outbox, live updates. The only code that talks to the network or storage. |
| `src/actions/`, `src/query/` | One definition per action; the one query language. |
| `src/shell/` | Router, layouts, side panel, toasts, settings, translations. Sections use `@shell` only. |
| `src/lib/` | Small shared helpers. `lib/legacy/` wraps the kept engines in `aird/static/js/`. |
| `src/styles/` | `app.css` (imports `src/themes.css`) and `tokens.css`. |
| `src/apps/<id>/` | One section: `manifest.ts`, screens, `i18n/en.json`, `<id>.css`, tests. |
| `src/public/<id>/` | Small entry points for pages guests open (booking, P2P, list previews). |
| `features/<id>.yml` | Every feature a section owes, its status and the test that proves it. |
| `tests/` | Shared unit tests. Section tests sit next to the section. |

Generated files (`*.generated.ts`, `*.generated.css`) are git-ignored and rebuilt by
every `web:*` command. Never edit them; a section never edits a shared registry.

## Commands

```bash
npm run web:check                          # types, lint, ownership, unit tests: run before every commit
npm run web:build                          # production build into aird/static/app/ (size limits enforced)
npm run web:watch                          # rebuild on change
npm run web:new-section -- <id> --path /<url> --plugin <plugin-id>
npm run web:e2e                            # Playwright against a staging Aird (never production)
scripts/pytest-next.sh                     # Python tests for aird/next (add paths to run others)
```

Run builds and tests with `nice`: the server also runs production.

## Rules

Lint enforces most of these (`scripts/eslint-plugin-aird-web.mjs`, `eslint.config.mjs`).

1. **Imports.** A section imports its own folder, kit parts (`@kit/button`,
   `@kit/menu`, …), `@contracts/*`, `@lib/*`, the public entries `@engine`,
   `@actions`, `@query`, `@shell`, and shell parts (`@shell/parts/settings`,
   `@shell/parts/tags`). Never another section, never engine or shell
   internals, never `aird/static/js` directly. Sections share through contracts,
   actions and search providers. The kit has no index file on purpose: esbuild
   can't split code through one, so a page would load every kit part.
   `web/package.json` marks the app free of import-time side effects, so nothing
   may rely on being imported for its side effects (register things by calling
   a function). A section's data source (`source.ts`, `source/**`) runs in the
   engine worker: it imports only `@engine/source`, contracts and lib, never
   Preact or the kit. A section's own workers (`workers/**`) likewise import
   only contracts, lib and other `workers/` files of the section. Only tests
   import `@engine/testing`.
2. **Network and storage.** Only `engine/` uses `fetch`, WebSocket, IndexedDB and
   cookies; only `lib/storage` uses localStorage. Sections ask the engine: a
   socket of a section's own protocol is `openSocket(path, …)` (see Data).
3. **HTML.** No `innerHTML` or `dangerouslySetInnerHTML`. Other people's HTML goes
   through `@lib/sanitize`: mail through `createFrameSanitizer({ url })`, into the
   `srcdoc` of a frame sandboxed without scripts, its `url()` deciding every link,
   image and font (an image proxy, an attachment); short rich text (invites,
   notes) through `RichText` from `@kit/rich-text`, which loads nothing. Each
   sanitizer has its own DOMPurify instance, so sections never share hooks.
4. **Look and feel.** Theme tokens only, no hex colours. Text colours come from
   `--fg-muted`, `--fg-accent`, `--fg-error`, … (`text-fg-*` classes), never from
   opacity or a raw theme colour: they keep 4.5:1 contrast in every theme
   (`web/src/styles/tokens.css`; the gallery's axe test checks every theme).
   Kit date and time pickers, no native date inputs. Motion from `kit/motion`,
   honouring reduced motion.
   Every interactive element shows hover, press, focus, loading, success, error
   and disabled states: every action, hover included, gets visible feedback.
5. **Words.** Every visible string goes through `t('<section>.<key>')`, with
   English in `i18n/en.json`. Guest pages load only their own namespaces:
   `setLanguage(lang, { spaces: ['core', 'public-booking'] })`.
6. **URLs.** Old URLs keep working: `/chat`, `/files/…`, `/lists?id=…`, `/polls?id=…`,
   public share links and the rest. A section maps its old forms in `legacyUrls`.
7. **Kept engines.** Chat crypto and key backup, Secure Chat, LiveKit calls,
   transfers, P2P, OneDrive sign-in and lists sync stay in `aird/static/js/` and keep
   their behaviour and wire formats. Changes to them are small additive hooks, and
   the golden tests recorded from `main` must keep passing.
8. **Browser storage names change only with a ledger entry** (people's keys and
   unsent edits live there, so a renamed or dropped key loses them; write the loss
   in your area's `docs/build-notes/cutover-ledger/<area>.md` first, or migrate the data). The
   names in use:
   IndexedDB `aird-chat-e2e`, `aird-enhanced-media`, `aird-list-blocks`,
   `aird-onedrive-fe`, `aird-transfer`; localStorage `aird.chat.*`, `aird.call.*`,
   `aird.gitlab.token.<host>`, `aird.gitlab.bridge`, `aird.onedriveFe.*`,
   `aird-enhanced-device-id`, `aird-list-actor`; sessionStorage
   `aird-enhanced-session-id`, `aird-enhanced-secure-v2`, `aird-identity-pin:*`,
   `share_token_<sid>`, `airdShareCreatePrefill`; also `aird-enhanced-alive`,
   `aird-lists-meta`, `aird-silenced-calls` and the `aird_theme` cookie.
9. **Bulwark is AGPL.** The feature catalog says what to build. Never read, copy or
   adapt Bulwark's code.
10. **Size.** Initial JS at most 70 KB gzipped; each section at most 150 KB before
    its lazy parts (editor, pdf.js, LiveKit). `web/budgets.json` holds the limits.

## Sections

`npm run web:new-section -- <id>` writes the standard shape. The manifest
(`src/contracts/section.ts`) declares routes (each screen loads lazily), old URLs,
the nav entry, actions, the search provider, settings and live topics. The build
collects every manifest, so a new section appears without editing shared files.

## Data

All data goes through the engine (`@engine`): one shape for mail, calendar,
contacts (JMAP) and Aird's own data. Records live at a `Where`
(`{ source, account, type }`) under an id. The engine runs in a worker per tab
(on the page when there is none), keeps an IndexedDB cache per person, and one
tab (the leader) keeps it fresh from live updates.

```tsx
const inbox = useQuery({ source: 'jmap', account, type: 'Email', filter, sort, properties });
// inbox.ids (undefined where not loaded yet), inbox.total, inbox.status, inbox.stale, inbox.pending
// call inbox.show(first, last) as the list scrolls; rows read useRow(where, id)
const { record, status } = useRecord(where, id, ['subject', 'bodyValues']);

const change = getEngine().change({ ...where, update: { [id]: { 'keywords/$seen': true } }, label: t('mail.markRead') });
await change.undo(); // cancels it if not sent yet (holdMs: undo send), else sends the reverse
```

- Changes show at once, survive offline and closing the tab, and are sent in
  order per account. Failures land in `engine.outbox` (Retry, Discard); for
  types marked `conflicts: 'ask'`, an offline edit that clashes with someone
  else's waits for `keepMine` or `discard`.
- `change.done` settles after the page shows the result; it rejects with
  `aborted` when undone or discarded.
- `engine.jmap([...calls])` for what isn't a record (search snippets, parsing);
  `'#ids': { resultOf: 0, path: '/ids' }` uses an earlier call's result in the
  same request. `engine.http` for Aird's JSON APIs. Errors are always
  `EngineError` with a `code` (`offline`, `auth_expired`, `rate_limited`,
  `jmap`, …).
- A protocol of a section's own (super search, P2P signalling, GitLab file
  comments, the admin policy feed, file streaming) gets
  `openSocket<In, Out>(path, { onMessage, onOpen, onClose, retry })`: a
  same-origin path, JSON frames (binary ones as `ArrayBuffer`), reconnects with
  growing delays and at once when back online, stops on `close()`, on 1008
  (signed out or refused) and after any close with `retry: false`. Records'
  live updates don't need one: they ride `/ws/chat` through the engine.
- Guest pages (`src/public/<id>`) start no engine: they import
  `'@engine/guest'` (`createHttp({ xsrf: readXsrfCookie })`, `EngineError`,
  `openSocket`). A section may import its own guest page's modules
  (`apps/share` → `public/share/p2p/…`, for what runs both signed in and for
  guests), but not the page's `main.tsx`, which mounts it; a guest page never
  imports its section, which would come into the guest bundle.
- A section with its own data writes `apps/<id>/source.ts` exporting a
  `SourceDef` (`get`, and as it can `query`, `queryChanges`, `changes`, `set`,
  live `topics`) as `default`; the build registers it.
- Tests use `@engine/testing`: `startTestEngine()` runs the engine against
  `FakeJmap`, a JMAP server in memory; `startTestTab()` with `fakeLocks()` and
  `fakeChannels()` gives a second tab sharing the cache. `FakeJmap` answers
  `unknownMethod` where Stalwart does. `fakeSockets()` records every
  `openSocket` and lets the test play the server (`accept`, `push`, `drop`).

### What Stalwart 1.2.2 does (checked on staging, 2026-12-10)

Check these again when Stalwart is upgraded.

- No `/query`: Thread, Identity, VacationResponse, ParticipantIdentity. No
  `/queryChanges`: those, Calendar, AddressBook, SieveScript. No `/changes`:
  VacationResponse, SieveScript.
- The engine lists Calendar, AddressBook, Identity, VacationResponse and
  ParticipantIdentity whole with `/get ids:null` (`useQuery` works as usual;
  `filter` takes `{ property: value }` pairs; `sort` is applied on the page),
  and reloads types without `/changes` when they change.
- `CalendarEvent/query`'s `after`/`before` and `Principal/getAvailability`
  look only at an event's first occurrence; `expandRecurrences: true` returns
  the master ids. Expand repeats yourself (busy times, agenda ranges).
- A `/get` that names `recurrenceRules` in `properties` gets none back; ask with
  `properties: null` for events that may repeat.
- `Principal/get` shows only the principals the person can reach;
  `Principal/query` is forbidden for people who aren't admins.
- `ContactCard/query`'s `text` filter matches names and addresses; `email`
  matches part of an address; `name` doesn't match a prefix.

## Actions

An action is written once, in the section's `actions()` module, and drives its
button, menu entry, keyboard shortcut, swipe, bulk bar entry and command bar
row (`@actions`):

```tsx
export const ARCHIVE: ActionDef = {
  id: 'mail.archive', label: 'mail.archive', icon: 'archive', shortcut: 'e', bulk: true, swipe: true,
  when: (ctx) => ctx.selection.length > 0,
  run: async (ctx) => ({ message: t('mail.archived'), undo: () => change.undo() }),
};
setSelection(refs);                       // what the screen has selected or open
const archive = useAction('mail.archive'); // null when it doesn't apply
<Button busy={archive.running} onClick={archive.run}>{archive.label}</Button>
```

Shortcuts: `'e'`, `'#'`, `'shift+3'`, `'mod+enter'` (Cmd on Apple keyboards,
Ctrl elsewhere), `'g i'` (one key, then the other). Single keys never fire
while typing. `runAction` asks first when `confirm` is set, shows the action as
busy, then a toast with Undo, or what went wrong.

Another section's action is the way to hand work to it (Files' "Share…" runs
Share's `share.create`). `ensureAction('share.create')` loads that section's
actions if nobody has yet and resolves the definition, or `undefined` when the
person may not use that section (hide the entry then);
`runActionById('share.create', { ...actionContext.value, selection: refs })`
loads and runs it. Since other sections load it, keep an `actions()` module
light: import a dialog inside `run`, not at the top.

## Search queries

One language everywhere (`@query`): `from:ana has:attachment -in:trash
(subject:"q3 plan" OR tag:work) larger:5MB before:2026-01-31`. `parseQuery`
gives a `QueryNode` tree (and positions, for editing); `printQuery` writes it
back. A section compiles the tree for its backend (`QueryCompiler`) and passes
`QueryInput` its fields (`commonFields([...], { is: { choices } })`) and a
`suggest` function for people, tags and folders; the box shows filters as
chips and suggests field names and values while typing.

## Shell (`@shell`)

The frame around every screen: a rail on tablets and desktops, a bottom bar on
phones, offline and signed-out strips, the side panel, the account menu, the
command bar (Ctrl/⌘ K) and the list of unsaved changes. Sections use:

- `navigate(url)`: inside the app when it shows that page, else a page load
  (sections the person may not use load from the server, which says so).
  On tablets and desktops the main area is tiles: a navigation updates the
  current tile (the focused one, or the one an open dialog came from). Code
  that navigates after an await passes the tile it started in:
  `navigate(url, { tile })`, with `tile` from `useTile()` (the screen's own
  tile) or `currentTile()` read before the await. `openLink(url)` is for pages
  opened from outside a screen (notification clicks): the tile already
  showing it, else one of that section, else a new tile.
- `openPanel({ key, title, render })` / `closePanel(key)`: beside the screen.
- `useSetting(key)`, from the manifest's `settings` (`account` ones follow the
  person through `/api/settings`; `device` ones stay in the browser).
- `useMe()`, `setBadge(topic, count)`, `openCommandBar(text)`, `theme`.
- `peopleSearch`: the shared people provider for pickers (contacts in every
  address book the person can read, and Aird users). One hit per address;
  `hit.person` has the address, Aird username, name and picture as known.
- `registerNoticeRenderer(kind, render)`: show a notify kind (`calendar.alert`)
  your own way instead of the toast, from the always-on layer; return false to
  get the toast. One tab in front shows each notice; hidden tabs leave it to
  the web push. A toast takes up to two buttons (`action`, then `actions`) and
  stays until closed with `timeoutMs: 0`.
- `Panes` (`@kit/layout`) for list | item screens: one pane at a time on
  phones, two on tablets, three with the aside on desktops. Inside a tile,
  `useBreakpoint()` and `Panes` go by the tile's width, so a narrow tile works
  like a phone. The dividers can be dragged; widths are kept per section.
- A manifest's `alwaysOn()` component is mounted on every page for people who
  may use the section (Chat's badge and call ring).
- `workerUrl(name)`: a section's own worker for heavy jobs (import, export, text
  extraction). The build turns `apps/<id>/workers/<id>-<job>.worker.ts` into a
  module worker under the engine worker's size limit, and the page lists its URL;
  start it with `new Worker(url, { type: 'module', name })`. It is null in tests
  and on pages from older builds, so keep a way to run the job on the page. Put
  the job's code under `workers/` too: the page may import it, the worker may
  import nothing that needs the page.
- Shell parts, imported on their own (`@shell/parts/<name>`) so only the
  sections that use one load it; a part with weight of its own goes there, not
  in `@shell`, which every section loads:
  - `@shell/parts/settings`: `SettingsFrame`, `SettingsGroup` and the rows bound
    to a setting (`SwitchSetting`, `ChoiceSetting`, `NumberChoiceSetting`,
    `NumberSetting`, `SavedNote`, `saveSetting`, `markSaved()` for forms that
    post to their own API). Every settings screen (Mail's, Profile's, Admin's)
    looks and works the same: the page list beside the page, or a list then a
    page on phones.
  - `@shell/parts/tags`: `useUserTags(ids)` and `<UserTagField tags={…} />`, a
    person's own tags on anything (files, lists, meetings); `tags.send` says
    whether to save them (never when they couldn't be read and nothing
    changed), `tags.ids()` makes the new ones first.
- `pickFiles({…})` and `pickFolder({…})`: pick in Files from anywhere (attach,
  share, save to). They open where the last pick was made; `confirm` runs with
  the dialog still open.
- From the kit: `openDialog(slot => …)` (`@kit/dialog`) shows a dialog of your
  own and waits for its answer; `useFileDrop`, `readDrop`, `chooseFiles` and
  `DropHint` (`@kit/drop`) take files dragged in or chosen, dropped folders
  read all the way down with each file's path kept.
- From `@lib/files`: `formatSize`, `fileIcon` (by MIME type, else extension),
  `joinPath`, `parentPath`, `encodePath`.

## Ownership and branches

`web/OWNERS.json` says which session owns which files. A side session works on
branch `next/<owner>` (or sets `AIRD_OWNER=<owner>`) and may change only its own
files; `npm run web:ownership` checks this and is part of `web:check`. Anything
unlisted belongs to the foundation session: ask it for changes to shared files
(`package.json`, configs, contracts, kit, engine, shell, `aird/main.py`, `ws.py`, …).

Finished branches are merged into `aird-next` in merge windows, each with a report
(ownership check, `web:check`, pytest, an e2e smoke run, feature coverage) and the
user's OK. Nothing is pushed, merged into `main` or deployed without the user's OK.

## Server side (`aird/next/`)

Packages under `aird/next/<name>/` plug in through hooks in their `__init__.py`:
`routes()`, `ensure_schema(conn)`, `jobs()`, `live_areas()` (see `aird/next/__init__.py`).
Every part is behind a flag that is off by default (`aird/next/flags.py`).

* JSON endpoints subclass `aird.next.core.http.NextJsonHandler`: signed-out callers
  get `401 {"error": "auth_required"}` (never a redirect), a flag that is off gives
  `404 {"error": "disabled"}`, writes need the `X-XSRFToken` header, and every
  error body matches `ApiError` in the wire schema.
* Live updates go through `aird.next.live` (`publish_state`, `publish_presence`,
  `notify`) on the existing `/ws/chat` socket.
* Worker-0 jobs are `aird.next.jobs.Job`s. Anything that talks to Stalwart sets
  `uses_stalwart=True` and calls `aird.next.core.staging.stalwart_allowed()` first.
* Server replies are tested against `aird/next/contracts/wire.schema.json`
  (`tests/next/`, using fastjsonschema).
* The JMAP gateway forwards only the methods in
  `aird/next/contracts/gateway_allowlist.json`.

## Staging

Never test against production. `scripts/staging/stalwart-up.sh` starts a
throwaway Stalwart (same image as production) on `127.0.0.1:28080`, with admin
credentials in `~/.config/aird-next/staging/admin.env` (mode 600, never printed).
A staging Aird runs from a worktree with `AIRD_STAGING=1`, its own data folder,
and both `AIRD_STALWART_URL` and `AIRD_STALWART_TOKEN` set explicitly (to the
staging Stalwart, or blank). Ports 28000–28999 are for staging. Docker runs as
`sudo -n docker`, and only on names starting `aird-staging-`. One e2e run at a time.
