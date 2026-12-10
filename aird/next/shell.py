"""Who gets the new web app on which URL, and its page.

The web build writes ``aird/static/app/manifest.json``: the entry files and, for
each section, the URL patterns it answers (from ``web/src/apps/<id>/manifest.ts``,
see ``scripts/web-sections.mjs``). A browser navigation to one of those URLs gets
the new app's page instead of the old one when

* the ``next_shell`` flag is on and the person is signed in,
* the section's plugin is on for them (flag and assignment),
* their switch for the section is on (staging-only sections: on staging servers),
* and the old handler agrees (``BaseHandler.shell_eligible``; Files: folders and
  file views only, never downloads or raw files; never shared files, exports,
  JSON or sign-in pages).

Everything else keeps the old response: API calls (``/api/…``, ``/admin/api/…``),
downloads, ranged requests, HEAD, frames, other clients (the Android app,
aird-cli), and ``?ui=old``.
URLs no old page serves (``/mail``, ``/next``) are answered by the handler from
:func:`page_handler`, added after every old route.

Switches: ``next_ui_section`` holds each section's default for everyone and
whether people may switch it themselves; ``next_ui_user`` holds a person's own
choice (or an admin's choice for them), which wins over the default.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import time
import urllib.parse
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import tornado.web

from aird.next import flags
from aird.next.core import staging

logger = logging.getLogger(__name__)

APP_DIR = Path(__file__).resolve().parent.parent / "static" / "app"
APP_URL = "/static/app/"
MODE_OLD = 0
MODE_NEW = 1
SECTION_ID_RE = re.compile(r"^[a-z][a-z0-9-]*$")
#: Shell screens that are not sections: always the new app.
SHELL_PATHS = frozenset({"/next"})
#: Where a new-only URL sends people whose section is off.
#: Where a section's URLs send people who have it off, when no old handler takes
#: the URL (new-only addresses such as /profile/security): its old page.
OFF_URLS = {"mail": "/webmail", "profile": "/profile", "admin": "/admin"}
_SEGMENT_RE = re.compile(r"^(:?)(.*?)([+*?]?)$")


# --------------------------------------------------------------------------- build


@dataclass(frozen=True)
class Section:
    id: str
    plugin: str | None
    staging: bool
    routes: tuple[str, ...]
    nav: str | None
    #: (route pattern, the files its screen needs beyond the app's own), from the build.
    preload: tuple[tuple[str, tuple[str, ...]], ...] = ()

    def answers(self, path: str) -> bool:
        return any(route_matches(pattern, path) for pattern in self.routes)

    def preload_for(self, path: str) -> tuple[str, ...]:
        """The files the screen *path* opens on needs, for the page to preload (none when unknown)."""
        return next((files for pattern, files in self.preload if route_matches(pattern, path)), ())


@dataclass(frozen=True)
class PublicEntry:
    """A page for people who are not signed in (web/src/public/<id>/main.tsx)."""

    id: str
    js: str
    preload: tuple[str, ...]


@dataclass(frozen=True)
class Build:
    id: str
    app_js: str
    app_css: str | None
    preload: tuple[str, ...]
    worker_js: str | None
    sections: tuple[Section, ...]
    public: tuple[PublicEntry, ...] = ()
    #: Section workers (web/src/apps/<id>/workers/<name>.worker.ts) as (name, file) pairs.
    workers: tuple[tuple[str, str], ...] = ()

    def section(self, section_id: str) -> Section | None:
        return next((s for s in self.sections if s.id == section_id), None)

    def public_entry(self, entry_id: str) -> PublicEntry | None:
        return next((e for e in self.public if e.id == entry_id), None)

    def section_for(self, path: str) -> Section | None:
        return next((s for s in self.sections if s.answers(path)), None)

    def prefixes(self) -> list[str]:
        """First URL segments of every section route, in order, without repeats."""
        seen: list[str] = []
        for section in self.sections:
            for pattern in section.routes:
                first = next((part for part in pattern.split("/") if part), "")
                if first and first not in seen:
                    seen.append(first)
        return seen


def route_matches(pattern: str, path: str) -> bool:
    """Whether preact-iso's router matches *path* with *pattern* (its ``exec``, ported)."""
    url = [part for part in path.split("/") if part]
    route = [part for part in pattern.split("/") if part]
    for i in range(max(len(url), len(route))):
        found = _SEGMENT_RE.match(route[i] if i < len(route) else "")
        assert found is not None  # the pattern matches any string
        is_param, name, flag = found.groups()
        value = url[i] if i < len(url) else None
        if not is_param and name == value:
            continue
        if not is_param and value and flag == "*":
            return True
        if not is_param or (not value and flag not in ("?", "*")):
            return False
        if flag in ("+", "*"):
            return True
    return True


def _parse_build(data: dict[str, Any]) -> Build | None:
    entries = data.get("entries") or {}
    app = entries.get("app")
    if not isinstance(app, dict) or not app.get("js"):
        return None
    worker = entries.get("worker") or {}
    public = []
    for name, entry in sorted(entries.items()):
        pid = name[len("public-"):] if isinstance(name, str) and name.startswith("public-") else ""
        if SECTION_ID_RE.match(pid) and isinstance(entry, dict) and entry.get("js"):
            public.append(PublicEntry(id=pid, js=str(entry["js"]), preload=tuple(str(p) for p in entry.get("preload") or ())))
    workers = []
    for name, entry in sorted(entries.items()):
        wid = name[len("worker-"):] if isinstance(name, str) and name.startswith("worker-") else ""
        if SECTION_ID_RE.match(wid) and isinstance(entry, dict) and entry.get("js"):
            workers.append((wid, str(entry["js"])))
    sections = []
    for item in data.get("sections") or []:
        sid = str(item.get("id") or "")
        if not SECTION_ID_RE.match(sid):
            continue
        routes = tuple(str(p) for p in item.get("routes") or () if isinstance(p, str))
        screens = item.get("preload") if isinstance(item.get("preload"), dict) else {}
        sections.append(
            Section(
                id=sid,
                plugin=item.get("plugin") or None,
                staging=bool(item.get("staging")),
                routes=routes,
                nav=item.get("nav") or None,
                preload=tuple(
                    (pattern, tuple(f for f in files if isinstance(f, str)))
                    for pattern, files in screens.items()
                    if pattern in routes and isinstance(files, list)
                ),
            )
        )
    return Build(
        id=str(data.get("build") or ""),
        app_js=str(app["js"]),
        app_css=app.get("css") or None,
        preload=tuple(str(p) for p in app.get("preload") or ()),
        worker_js=worker.get("js") or None,
        sections=tuple(sections),
        public=tuple(public),
        workers=tuple(workers),
    )


_manifest_path = APP_DIR / "manifest.json"
_loaded: tuple[float, Build | None] = (-1.0, None)
_checked_at = -10.0


def use_manifest(path: Path | None) -> None:
    """Read the build from *path* (tests), or from the default place with None."""
    global _manifest_path, _loaded, _checked_at
    _manifest_path = path or APP_DIR / "manifest.json"
    _loaded = (-1.0, None)
    _checked_at = -10.0


def current_build() -> Build | None:
    """The deployed build, re-read when manifest.json changes (checked at most once a second)."""
    global _loaded, _checked_at
    now = time.monotonic()
    if now - _checked_at < 1.0:
        return _loaded[1]
    _checked_at = now
    try:
        mtime = _manifest_path.stat().st_mtime
    except OSError:
        _loaded = (-1.0, None)
        return None
    if mtime == _loaded[0]:
        return _loaded[1]
    try:
        build = _parse_build(json.loads(_manifest_path.read_text(encoding="utf-8")))
    except (OSError, ValueError, TypeError, AttributeError):
        logger.warning("new web app: %s is unreadable; the old UI stays", _manifest_path, exc_info=True)
        build = None
    _loaded = (mtime, build)
    return build


# ------------------------------------------------------------------------ switches

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_ui_section (
    section TEXT PRIMARY KEY,
    default_mode INTEGER NOT NULL DEFAULT 0,
    opt_in INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS next_ui_user (
    username TEXT NOT NULL,
    section TEXT NOT NULL,
    mode INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (username, section)
);
"""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _check_section(section: str) -> None:
    if not SECTION_ID_RE.match(section or ""):
        raise ValueError(f"bad section id {section!r}")


def _check_mode(mode: Any) -> int:
    if mode not in (MODE_OLD, MODE_NEW) or isinstance(mode, bool):
        raise ValueError("mode must be 0 or 1")
    return int(mode)


def policies(conn: sqlite3.Connection | None) -> dict[str, dict[str, Any]]:
    """Section -> {"default": 0|1, "optIn": bool} for sections an admin has set."""
    if conn is None:
        return {}
    rows = conn.execute("SELECT section, default_mode, opt_in FROM next_ui_section").fetchall()
    return {row[0]: {"default": MODE_NEW if row[1] else MODE_OLD, "optIn": bool(row[2])} for row in rows}


def own_choices(conn: sqlite3.Connection | None, username: str) -> dict[str, int]:
    """Section -> the person's own switch, where one is set."""
    if conn is None or not username:
        return {}
    rows = conn.execute("SELECT section, mode FROM next_ui_user WHERE username = ?", (username,)).fetchall()
    return {row[0]: MODE_NEW if row[1] else MODE_OLD for row in rows}


def switches_for(conn: sqlite3.Connection | None, username: str, section_ids: list[str] | tuple[str, ...]) -> dict[str, int]:
    """Section id -> 1 (new UI) or 0 (old UI) for *username*; all 0 while next_shell is off."""
    if not flags.enabled(flags.NEXT_SHELL):
        return {sid: MODE_OLD for sid in section_ids}
    rules = policies(conn)
    own = own_choices(conn, username)
    out: dict[str, int] = {}
    for sid in section_ids:
        if sid in own:
            out[sid] = own[sid]
        else:
            out[sid] = rules.get(sid, {}).get("default", MODE_OLD)
    return out


def set_own_choice(conn: sqlite3.Connection, username: str, section: str, mode: int | None, *, by: str) -> None:
    """Set *username*'s switch for *section*; None goes back to the section's default."""
    _check_section(section)
    if mode is None:
        conn.execute("DELETE FROM next_ui_user WHERE username = ? AND section = ?", (username, section))
    else:
        conn.execute(
            """
            INSERT INTO next_ui_user (username, section, mode, updated_at, updated_by)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(username, section) DO UPDATE SET
                mode = excluded.mode, updated_at = excluded.updated_at, updated_by = excluded.updated_by
            """,
            (username, section, _check_mode(mode), _now(), by),
        )
    conn.commit()


def set_policy(conn: sqlite3.Connection, section: str, *, default: int, opt_in: bool, by: str) -> None:
    _check_section(section)
    conn.execute(
        """
        INSERT INTO next_ui_section (section, default_mode, opt_in, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(section) DO UPDATE SET
            default_mode = excluded.default_mode, opt_in = excluded.opt_in,
            updated_at = excluded.updated_at, updated_by = excluded.updated_by
        """,
        (section, _check_mode(default), 1 if opt_in else 0, _now(), by),
    )
    conn.commit()


def people_with_choice(conn: sqlite3.Connection, section: str) -> list[dict[str, Any]]:
    _check_section(section)
    rows = conn.execute(
        "SELECT username, mode, updated_at, updated_by FROM next_ui_user WHERE section = ? ORDER BY username",
        (section,),
    ).fetchall()
    return [{"username": r[0], "mode": MODE_NEW if r[1] else MODE_OLD, "updatedAt": r[2], "updatedBy": r[3]} for r in rows]


def may_switch(conn: sqlite3.Connection | None, section: str, *, is_admin: bool) -> bool:
    return is_admin or bool(policies(conn).get(section, {}).get("optIn"))


def people_on(conn: sqlite3.Connection | None, section_id: str) -> list[str]:
    """Active people who get the new UI for *section_id*, by username.

    Empty while next_shell is off or the deployed build has no such section.
    Server parts that only matter to people using a section (the mail live
    bridge) use this to decide whom to serve.
    """
    build = current_build()
    section = build.section(section_id) if build else None
    if conn is None or section is None or not flags.enabled(flags.NEXT_SHELL):
        return []
    if section.staging and not staging.is_staging():
        return []
    if policies(conn).get(section_id, {}).get("default") == MODE_NEW:
        rows = conn.execute(
            "SELECT u.username FROM users u WHERE u.active = 1 AND NOT EXISTS ("
            "SELECT 1 FROM next_ui_user c WHERE c.username = u.username AND c.section = ? AND c.mode = 0"
            ") ORDER BY u.username",
            (section_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT c.username FROM next_ui_user c JOIN users u ON u.username = c.username "
            "WHERE c.section = ? AND c.mode = 1 AND u.active = 1 ORDER BY c.username",
            (section_id,),
        ).fetchall()
    names = [row[0] for row in rows]
    if section.plugin:
        names = [name for name in names if plugin_on(section.plugin, name, conn)]
    return names


# ---------------------------------------------------------------------------- gate


def plugin_on(plugin_id: str, username: str, conn: sqlite3.Connection | None) -> bool:
    """The plugin is available, its flag is on, and it is assigned to *username*."""
    from aird.plugins.access import catalog, user_may_use_plugin
    from aird.utils.util import is_feature_enabled

    item = next((entry for entry in catalog() if entry["id"] == plugin_id), None)
    if item is None or not item.get("available"):
        return False
    return bool(is_feature_enabled(item["flag"], False)) and user_may_use_plugin(plugin_id, username, conn)


def section_on(section: Section, username: str, conn: sqlite3.Connection | None) -> bool:
    """Whether *username* gets the new UI for *section* (next_shell assumed on)."""
    if section.staging:
        return staging.is_staging()
    if section.plugin and not plugin_on(section.plugin, username, conn):
        return False
    return switches_for(conn, username, (section.id,)).get(section.id) == MODE_NEW


#: The service worker (aird/static/js/sw.js) loads the pages it handles with
#: fetch(), which browsers send as Sec-Fetch-Dest: empty; it marks those page
#: loads with this header, so a reload or a notification click still counts.
NAVIGATION_HEADER = "X-Aird-Navigation"

#: URLs that answer with data, never a page, even when a section's pattern
#: would match them (an admin opening /admin/api/… in a tab gets the JSON).
DATA_PREFIXES = ("/api/", "/admin/api/")


def is_navigation(request: Any) -> bool:
    """A top-level page load in a browser (not fetch, a frame, or another client)."""
    dest = request.headers.get("Sec-Fetch-Dest")
    if request.headers.get(NAVIGATION_HEADER) == "1" and dest in (None, "empty"):
        return True
    if dest is not None:
        return dest == "document"
    # Browsers without Fetch Metadata: a request for an HTML page that is not XHR.
    return "text/html" in request.headers.get("Accept", "") and not request.headers.get("X-Requested-With")


def _username(handler: Any) -> str:
    from aird.handlers.base_handler import get_username_string_for_db

    return get_username_string_for_db(handler) or ""


def _conn(handler: Any) -> sqlite3.Connection | None:
    return getattr(handler, "db_conn", None)


def wanted(handler: Any) -> Section | str | None:
    """What *handler*'s request should get from the new app: a section, a shell path, or None (old page)."""
    request = handler.request
    if request.method != "GET" or not is_navigation(request):
        return None
    if request.path.startswith(DATA_PREFIXES):
        return None
    if handler.get_query_argument("ui", "") == "old" or not flags.enabled(flags.NEXT_SHELL):
        return None
    path = request.path.rstrip("/") or "/"
    build = current_build()
    if build is None:
        return None
    if path in SHELL_PATHS:
        return path if handler.current_user else None
    section = build.section_for(request.path)
    if section is None or not handler.current_user:
        return None
    username = _username(handler)
    if not username or not section_on(section, username, _conn(handler)):
        return None
    try:
        eligible = bool(handler.shell_eligible())
    except Exception:
        logger.exception("shell_eligible failed on %s; the old page stays", request.path)
        return None
    return section if eligible else None


def _off_url(section: Section, path: str) -> str | None:
    """Where people with *section* off go from *path*: its old page, never *path* itself."""
    fallback = OFF_URLS.get(section.id)
    if not fallback or fallback.rstrip("/") == (path.rstrip("/") or "/"):
        return None
    return fallback


def _login_redirect(handler: Any) -> str:
    """Where ``@tornado.web.authenticated`` sends a signed-out request: the login URL with next=."""
    url = handler.get_login_url()
    if "?" in url:
        return url
    next_url = handler.request.full_url() if urllib.parse.urlsplit(url).scheme else handler.request.uri
    return url + "?" + urllib.parse.urlencode({"next": next_url})


def _page_load_without_get(handler: Any) -> bool:
    """A page load of a section's URL that the old handler only takes as a form post.

    Such a handler has no get(), so Tornado would answer 405. Before the person
    has an Aird session (the edge let them through Authentik, but /login's
    header sign-in hasn't run yet), send them to sign in and back, as
    ``@authenticated`` does; people with the section off go to its old page
    (OFF_URLS), as they do from its new-only URLs.
    """
    request = handler.request
    if request.method != "GET" or not is_navigation(request) or request.path.startswith(DATA_PREFIXES):
        return False
    if getattr(type(handler), "get", None) is not tornado.web.RequestHandler.get:
        return False
    if not flags.enabled(flags.NEXT_SHELL):
        return False
    build = current_build()
    section = build.section_for(request.path) if build else None
    if section is None:
        return False
    if not handler.current_user:
        handler.redirect(_login_redirect(handler))
        return True
    fallback = _off_url(section, request.path)
    if fallback and not section_on(section, _username(handler), _conn(handler)):
        handler.redirect(fallback)
        return True
    return False


def maybe_serve(handler: Any) -> bool:
    """Called from ``BaseHandler.prepare``: render the new app's page when it is wanted."""
    try:
        target = wanted(handler)
        if target is None:
            return _page_load_without_get(handler)
    except Exception:
        logger.exception("new web app gate failed on %s; the old page stays", handler.request.path)
        return False
    render_page(handler, target if isinstance(target, Section) else None)
    return True


def scope_for(build: Build, username: str, conn: sqlite3.Connection | None) -> list[str]:
    """First URL segments the new app serves to *username*: shell screens and switched-on sections."""
    scope = [path.strip("/") for path in sorted(SHELL_PATHS)]
    for section in build.sections:
        if not section_on(section, username, conn):
            continue
        for pattern in section.routes:
            first = next((part for part in pattern.split("/") if part), "")
            if first and first not in scope:
                scope.append(first)
    return scope


def render_page(handler: Any, section: Section | None = None) -> None:
    from aird.plugins.access import PLUGIN_CALLS, PLUGIN_CHAT

    build = current_build()
    if build is None:
        raise tornado.web.HTTPError(503)
    username = _username(handler)
    conn = _conn(handler)
    chat = plugin_on(PLUGIN_CHAT, username, conn)
    handler.xsrf_token  # noqa: B018 - sets the _xsrf cookie when it is missing
    handler.set_header("Vary", f"Sec-Fetch-Dest, Accept, {NAVIGATION_HEADER}")
    # The service worker keeps one copy of this page for offline starts, used
    # for URLs under these first segments (aird/static/js/sw.js).
    handler.set_header("X-Aird-Shell", "1")
    scope = ",".join(scope_for(build, username, conn))
    handler.set_header("X-Aird-Shell-Scope", scope)
    handler.render(
        "next_shell.html",
        build=build,
        app_url=APP_URL,
        # The app follows links to these in place before /api/me loads (runsHere in '@shell').
        scope=scope,
        # workerUrl() in '@shell' reads this; the template escapes it for the attribute.
        workers_json=json.dumps({name: APP_URL + js for name, js in build.workers}, separators=(",", ":")) if build.workers else "",
        username=username,
        chat_user=username if chat else "",
        calls_enabled=chat and plugin_on(PLUGIN_CALLS, username, conn),
        staging=staging.is_staging(),
        # The screen this page opens on: its code loads alongside the app's.
        screen_preload=section.preload_for(handler.request.path) if section else (),
    )


def page_handler() -> type:
    """The handler for URLs that only the new app serves (``/mail``, ``/next``, …)."""
    from aird.handlers.base_handler import BaseHandler

    class NextShellPageHandler(BaseHandler):
        # BaseHandler.prepare has already served the page when the person has the
        # section on; reaching get() means they do not (or this is not a page load).
        @tornado.web.authenticated
        def get(self, *_args: str) -> None:
            build = current_build()
            section = build.section_for(self.request.path) if build else None
            if section is not None and flags.enabled(flags.NEXT_SHELL) and is_navigation(self.request):
                fallback = _off_url(section, self.request.path)
                if fallback:
                    self.redirect(fallback)
                    return
            raise tornado.web.HTTPError(404)

    return NextShellPageHandler


def template_helpers(handler: Any) -> dict[str, Any]:
    """For old pages' nav: whether Email opens the new Mail, and whether to offer /next.

    Both are lazy and never raise: an old page must render whatever happens here.
    """

    def signed_in_with_shell() -> tuple[Build, str] | None:
        if not handler.current_user or not flags.enabled(flags.NEXT_SHELL):
            return None
        build = current_build()
        username = _username(handler)
        return (build, username) if build is not None and username else None

    def mail_in_new_look() -> bool:
        try:
            found = signed_in_with_shell()
            section = found[0].section("mail") if found else None
            return bool(found and section and section_on(section, found[1], _conn(handler)))
        except Exception:
            logger.debug("mail switch check failed", exc_info=True)
            return False

    def new_look_offered() -> bool:
        try:
            found = signed_in_with_shell()
            if not found:
                return False
            build, username = found
            ids = [s.id for s in build.sections if not s.staging]
            if not ids:
                return False
            conn = _conn(handler)
            if handler.is_admin_user() or any(rule.get("optIn") for rule in policies(conn).values()):
                return True
            return any(mode == MODE_NEW for mode in switches_for(conn, username, ids).values())
        except Exception:
            logger.debug("new look offer check failed", exc_info=True)
            return False

    return {"next_mail_in_app": mail_in_new_look, "next_new_look_offered": new_look_offered}


def routes() -> list:
    """One route per first URL segment of the new app's own URLs; old routes come first and win."""
    handler = page_handler()
    build = current_build()
    prefixes = build.prefixes() if build else []
    for path in sorted(SHELL_PATHS):
        first = path.strip("/")
        if first not in prefixes:
            prefixes.append(first)
    return [(rf"/{re.escape(prefix)}(?:/.*)?", handler) for prefix in prefixes]
