"""The web app's page, and which URLs it answers.

The web build writes ``aird/static/app/manifest.json``: the entry files and, for
each section, the URL patterns it answers (from ``web/src/apps/<id>/manifest.ts``,
see ``scripts/web-sections.mjs``). A browser page load of one of those URLs by a
signed-in person gets the app's page (:func:`maybe_serve`, called from
``BaseHandler.prepare``), unless the URL's handler answers that request itself
(``BaseHandler.shell_eligible``: downloads, raw files, exports, JSON, the admin
sign-in). Staging-only sections exist on staging servers only. A section whose
plugin is off for the person still gets the page, with status 403, and the app
shows that the section isn't available to them.

Everything else stays with the URL's handler: API calls (``/api/…``,
``/admin/api/…``), downloads, ranged requests, HEAD, frames, and other clients
(the Android app, aird-cli). URLs no other handler takes (``/mail``,
``/admin/users``, …) are answered by the handler from :func:`page_handler`,
added after every other route. Without a build there is no page to give:
those requests get a 503 that says so.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import time
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import tornado.web

from aird.next.core import staging

logger = logging.getLogger(__name__)

APP_DIR = Path(__file__).resolve().parent.parent / "static" / "app"
APP_URL = "/static/app/"
SECTION_ID_RE = re.compile(r"^[a-z][a-z0-9-]*$")
_SEGMENT_RE = re.compile(r"^(:?)(.*?)([+*?]?)$")
#: Shown on the 503 page when there is no build (``npm run web:build`` makes one).
NO_BUILD = "The web app isn't installed on this server"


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
        """The section answering *path* on this server (staging-only ones only on staging)."""
        here = staging.is_staging()
        return next((s for s in self.sections if (here or not s.staging) and s.answers(path)), None)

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
        logger.warning("web app: %s is unreadable; its pages answer 503", _manifest_path, exc_info=True)
        build = None
    _loaded = (mtime, build)
    return build


def no_build() -> tornado.web.HTTPError:
    """The 503 for a page the app would show, when there is no build to show it with."""
    logger.error("web app: no build at %s; build it with `npm run web:build`", _manifest_path)
    return tornado.web.HTTPError(503, reason=NO_BUILD)


# ---------------------------------------------------------------------------- gate


def plugin_on(plugin_id: str, username: str, conn: sqlite3.Connection | None) -> bool:
    """The plugin is available, its flag is on, and it is assigned to *username*."""
    from aird.plugins.access import catalog, user_may_use_plugin
    from aird.utils.util import is_feature_enabled

    item = next((entry for entry in catalog() if entry["id"] == plugin_id), None)
    if item is None or not item.get("available"):
        return False
    return bool(is_feature_enabled(item["flag"], False)) and user_may_use_plugin(plugin_id, username, conn)


def may_use(section: Section, username: str, conn: sqlite3.Connection | None) -> bool:
    """Whether *username* may use *section*: its plugin (if it has one) is on for them."""
    from aird.next.admin.features import FILES, allows

    if section.plugin == FILES:
        # Files is no plugin (the catalog has none): only the person's own switch counts.
        return allows(conn, username, FILES)
    return not section.plugin or plugin_on(section.plugin, username, conn)


def home_path(username: str, conn: sqlite3.Connection | None) -> str:
    """Where ``/`` goes: Files, or the first section still on when Files is off for the person."""
    from aird.next.admin.features import FILES, allows

    if allows(conn, username, FILES):
        return "/files/"
    build = current_build()
    for section_id in ("mail", "chat", "calendar"):
        if build and any(s.id == section_id and may_use(s, username, conn) for s in build.sections):
            return f"/{section_id}"
    return "/profile"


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


def _page_load(request: Any) -> bool:
    return request.method == "GET" and is_navigation(request) and not request.path.startswith(DATA_PREFIXES)


def _username(handler: Any) -> str:
    from aird.handlers.base_handler import get_username_string_for_db

    return get_username_string_for_db(handler) or ""


def _conn(handler: Any) -> sqlite3.Connection | None:
    return getattr(handler, "db_conn", None)


def wanted(handler: Any) -> Section | None:
    """The section whose page answers *handler*'s request, or None when the handler answers it."""
    request = handler.request
    if not _page_load(request):
        return None
    build = current_build()
    section = build.section_for(request.path) if build else None
    if section is None or not handler.current_user:
        return None
    try:
        eligible = bool(handler.shell_eligible())
    except Exception:
        logger.exception("shell_eligible failed on %s; its handler answers", request.path)
        return None
    return section if eligible else None


def _login_redirect(handler: Any) -> str:
    """Where ``@tornado.web.authenticated`` sends a signed-out request: the login URL with next=."""
    url = handler.get_login_url()
    if "?" in url:
        return url
    next_url = handler.request.full_url() if urllib.parse.urlsplit(url).scheme else handler.request.uri
    return url + "?" + urllib.parse.urlencode({"next": next_url})


def _page_load_without_get(handler: Any) -> bool:
    """A signed-out page load of a section's URL whose handler takes only form posts.

    Such a handler has no get(), so Tornado would answer 405. Before the person
    has an Aird session (the edge let them through Authentik, but /login's
    header sign-in hasn't run yet), send them to sign in and back, as
    ``@authenticated`` does; signed in, :func:`wanted` gives them the page.
    """
    request = handler.request
    if not _page_load(request) or handler.current_user:
        return False
    if getattr(type(handler), "get", None) is not tornado.web.RequestHandler.get:
        return False
    build = current_build()
    if build is None or build.section_for(request.path) is None:
        return False
    handler.redirect(_login_redirect(handler))
    return True


def maybe_serve(handler: Any) -> bool:
    """Called from ``BaseHandler.prepare``: answer with the app's page when the request wants it."""
    section = wanted(handler)
    if section is None:
        return _page_load_without_get(handler)
    render_page(handler, section)
    return True


def scope_for(build: Build, username: str, conn: sqlite3.Connection | None) -> list[str]:
    """First URL segments of the sections *username* may use here."""
    scope: list[str] = []
    here = staging.is_staging()
    for section in build.sections:
        if (section.staging and not here) or not may_use(section, username, conn):
            continue
        for pattern in section.routes:
            first = next((part for part in pattern.split("/") if part), "")
            if first and first not in scope:
                scope.append(first)
    return scope


def public_origin() -> str:
    """The origin of AIRD_PUBLIC_BASE_URL (``https://example.com``), or '' when it isn't set.

    The page carries it (``data-site``) so links people share point at the public
    address even when the page was opened under another name.
    """
    from urllib.parse import urlparse

    import aird.config as app_config

    parsed = urlparse(str(getattr(app_config, "PUBLIC_BASE_URL", "") or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return ""
    return f"{parsed.scheme}://{parsed.netloc}".lower()


def render_page(handler: Any, section: Section | None = None) -> None:
    """Answer with the app's page; 403 when *section*'s plugin is off for the person, 503 without a build."""
    from aird.plugins.access import PLUGIN_CALLS, PLUGIN_CHAT

    build = current_build()
    if build is None:
        raise no_build()
    username = _username(handler)
    conn = _conn(handler)
    if section is not None and not may_use(section, username, conn):
        # The page still loads: the app says the section isn't theirs to use.
        handler.set_status(403)
    chat = plugin_on(PLUGIN_CHAT, username, conn)
    handler.xsrf_token  # noqa: B018 - sets the _xsrf cookie when it is missing
    handler.set_header("Vary", f"Sec-Fetch-Dest, Accept, {NAVIGATION_HEADER}")
    # The service worker keeps one copy of this page for offline starts, used
    # for URLs under these first segments (aird/static/js/sw.js).
    handler.set_header("X-Aird-Shell", "1")
    handler.set_header("X-Aird-Shell-Scope", ",".join(scope_for(build, username, conn)))
    handler.render(
        "next_shell.html",
        build=build,
        app_url=APP_URL,
        # workerUrl() in '@shell' reads this; the template escapes it for the attribute.
        workers_json=json.dumps({name: APP_URL + js for name, js in build.workers}, separators=(",", ":")) if build.workers else "",
        username=username,
        chat_user=username if chat else "",
        calls_enabled=chat and plugin_on(PLUGIN_CALLS, username, conn),
        staging=staging.is_staging(),
        site=public_origin(),
        # The screen this page opens on: its code loads alongside the app's.
        screen_preload=section.preload_for(handler.request.path) if section else (),
    )


def serve_page(handler: Any) -> None:
    """Answer with the app's page for the request's URL, from any handler (503 without a build)."""
    build = current_build()
    render_page(handler, build.section_for(handler.request.path) if build else None)


def page_handler() -> type:
    """The handler for URLs that only the app serves (``/mail``, ``/admin/users``, …)."""
    from aird.handlers.base_handler import BaseHandler

    class NextShellPageHandler(BaseHandler):
        # BaseHandler.prepare has already answered a page load of a section's
        # URL; what reaches get() is no page load, or no section's URL here.
        @tornado.web.authenticated
        def get(self, *_args: str) -> None:
            if _page_load(self.request) and current_build() is None:
                raise no_build()
            raise tornado.web.HTTPError(404)

    return NextShellPageHandler


def routes() -> list:
    """One route per first URL segment of the app's URLs; the other routes come first and win."""
    build = current_build()
    if build is None:
        logger.error("web app: no build at %s, so its URLs answer 404 until it is built and Aird restarts", _manifest_path)
        return []
    handler = page_handler()
    return [(rf"/{re.escape(prefix)}(?:/.*)?", handler) for prefix in build.prefixes()]
