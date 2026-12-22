"""HTTP for references (flag ``references``; JSON, writes need the XSRF header).

``POST   /api/refs/resolve``          ``{tokens: [{kind, name}]}`` (at most 200) → ``{items: [ResolvedRef]}``,
                                     one per token in order (see :mod:`aird.next.refs.resolve`)
``POST   /api/refs/names``            ``{kind, id, accountId?, title?}`` → ``{kind, name, token}``: the short
                                     name for a picked item (minted for groups, lines, mail, events, files
                                     and contacts; the slug, username or tag name otherwise)
``GET    /api/refs/linked?kind=&name=`` → ``{places: [{place_kind, place_id, title, url}]}`` ("Linked from",
                                     only places you may open)
``POST   /api/refs/uses``             ``{place: {kind, id, title?, message?}, audience?, tokens}`` → ``{ok, added,
                                     removed}``: references in a chat message or a mail/event, which the
                                     server can't read. You must be in the chat, or be the writer.
``POST   /api/refs/shares``           ``{kind, name, place: {kind, id}, snapshot?, files?: [{index, data}]}``
                                     → 201 ``{id, share}`` (owner only; ``data`` base64, small files only)
``GET    /api/refs/shares/<id>``      → ``Share`` ``{id, kind, name, owner, place, createdAt, snapshot}``
``DELETE /api/refs/shares/<id>``      → ``{deleted: true}`` (owner)
``GET    /api/refs/shares/<id>/files/<n>`` → the bytes of attachment *n* (a file share: ``0``, the file)
``PUT    /api/refs/shares/<id>/files/<n>`` raw bytes (owner, at most 25 MB) → ``{attachment}``
``POST   /api/refs/access``           ``{kind, name}`` → ``{requested: true}``, whatever happened
``GET    /api/refs/access/<id>``      → ``AccessRequest`` (its owner)
``POST   /api/refs/access/<id>``      ``{allow, snapshot?}`` → ``{ok, state}`` (its owner; 409
                                     ``snapshot_needed`` when allowing an email, event or contact that was
                                     never shared before and no snapshot was sent)
``POST   /api/refs/access/act``       the Allow / Deny buttons on the pushed request
                                     (:class:`aird.next.core.push.PushActionHandler`)
``GET    /r/<word>/<name>``           the link in mail and elsewhere (see :class:`RefPageHandler`)

``GET /api/refs/groups?q=`` (the ``@@`` picker) is served by :mod:`aird.next.tags.handlers`.

End-to-end (flag ``e2ee``, see :mod:`aird.next.refs.sealed`): titles may be
sealed (``e2e1.…``) and are kept as sent; answers with a sealed title add
``space`` and ``field``, a sealed share adds them for its snapshot, and the old
Android app (``AirdAndroid`` without ``e2ee/1``) also gets ``"e2e":
"required-app-update"`` on those. ``/api/refs/uses`` takes ``tokens`` as
``[{kind, name}]`` or written out (``"$$groceries"``).

Errors: 400 ``bad_request`` (detail: the field), 403 ``forbidden``, 404
``not_found`` (also for things you may not see: the two look the same), 409
``conflict``, 413 ``too_large`` / ``quota_exceeded``, 429 ``rate_limited``.
"""

from __future__ import annotations

import base64
import binascii
import html
import logging
import re
import sqlite3
from collections.abc import Callable
from typing import Any
from urllib.parse import quote

import tornado.iostream

from aird.handlers.base_handler import BaseHandler, get_username_string_for_db
from aird.next import flags
from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.core.push import PushActionHandler
from aird.next.refs import access, e2ee, kinds, people, places, registry, resolve, sealed, shares, tokens, uses
from aird.next.refs.schema import now_ms, ready

logger = logging.getLogger(__name__)

FLAG = "references"
CHUNK = 256 * 1024
#: /r/ misses an address may make in WINDOW_S before it gets 429.
MISS_LIMIT = 30
WINDOW_S = 600
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,255}$")
#: Types a share's file may be shown as in the page; anything else is a download.
_INLINE = re.compile(r"^(image/(png|jpeg|gif|webp|avif)|application/pdf|video/(mp4|webm)|audio/[a-z0-9.+-]+|text/plain)$")


def _conn() -> sqlite3.Connection:
    conn = shares_conn()
    if conn is None:
        raise ApiError(503, "unavailable", "database")
    return conn


def shares_conn() -> sqlite3.Connection | None:
    from aird.plugins.collab.schema import collab_conn

    return collab_conn()


class _RefsHandler(NextJsonHandler):
    flag = FLAG
    max_body_bytes = 256 * 1024

    def run(self, work: Callable[[Any], Any], *, status: int = 200) -> None:
        conn = _conn()
        try:
            try:
                reply = work(ready(conn))
            except shares.ShareError as exc:
                raise ApiError(exc.status, exc.code, exc.detail) from None
            except access.AccessError as exc:
                raise ApiError(exc.status, exc.code, exc.detail) from None
            except registry.RegistryError as exc:
                raise ApiError(400, "bad_request", str(exc)) from None
            self.send_json(reply, status)
        finally:
            conn.close()

    def for_app(self, item: dict[str, Any]) -> dict[str, Any]:
        """*item* marked for the old Android app when it carries something sealed (``space``)."""
        return e2ee.mark_for_app(item, self.request.headers.get("User-Agent"), sealed="space" in item)

    def kind_name(self, kind: Any, name: Any) -> tuple[str, str]:
        if not isinstance(kind, str) or kind not in kinds.KINDS:
            raise ApiError(400, "bad_request", "kind")
        if not isinstance(name, str) or not kinds.valid_name(kind, name):
            raise ApiError(400, "bad_request", "name")
        return kind, name


# --------------------------------------------------------------------------- resolve, names, linked


class ResolveHandler(_RefsHandler):
    def post(self) -> None:
        raw = self.json_body().get("tokens")
        if not isinstance(raw, list):
            raise ApiError(400, "bad_request", "tokens")
        if len(raw) > resolve.MAX_TOKENS:
            raise ApiError(400, "bad_request", "too_many")
        wanted: list[tuple[str, str]] = []
        for item in raw:
            kind = item.get("kind") if isinstance(item, dict) else None
            name = item.get("name") if isinstance(item, dict) else None
            wanted.append((kind if isinstance(kind, str) else "", name if isinstance(name, str) else ""))
        viewer = self.username
        self.run(lambda conn: {"items": [self.for_app(item) for item in resolve.resolve(conn, viewer, wanted)]})


def _text(value: Any, limit: int) -> str:
    """A title from the body: tidied, or a sealed one as given (see :mod:`aird.next.refs.sealed`)."""
    return sealed.clean_title(value, limit)


def name_for(conn: Any, viewer: str, kind: str, item_id: str, account: str, title: str) -> str:
    """The short name of a picked item, minting one where needed. Raises ApiError (404 for what you can't open)."""
    from aird.next.refs.resolve import _Viewer  # noqa: PLC2701 - same package

    if kind == kinds.PERSON:
        found = people.user(conn, item_id)
        if found is None or not found["active"] or not kinds.valid_name(kinds.PERSON, found["username"]):
            raise ApiError(404, "not_found")
        return str(found["username"])
    if kind == kinds.GROUP:
        if item_id not in people.groups_of(conn.conn, viewer):
            raise ApiError(404, "not_found")
        return registry.mint(conn, kind=kind, target_id=item_id, owner="", title=title or item_id)
    if kind == kinds.TAG:
        tag_id = int(item_id) if item_id.isdigit() else -1
        for row in _Viewer(conn, viewer).tags():
            if int(row["id"]) == tag_id:
                if sealed.is_sealed(str(row["name"])):
                    # A sealed name can't be written as a token: a random one stands for it.
                    return registry.mint(conn, kind=kinds.TAG, target_id=str(tag_id), owner="", title=str(row["name"]))
                name = kinds.tag_name(str(row["name"]))
                if not name:
                    raise ApiError(400, "bad_request", "not_referenceable")
                return name
        raise ApiError(404, "not_found")
    if kind in (kinds.LIST, kinds.POLL, kinds.MEET):
        table, check = {
            kinds.LIST: ("collab_lists", places.may_view_list),
            kinds.POLL: ("polls", places.may_view_poll),
            kinds.MEET: ("meets", places.may_view_meet),
        }[kind]
        row = conn.execute(f"SELECT * FROM {table} WHERE id = ?", (item_id,)).fetchone()  # noqa: S608 - fixed tables
        slug = str(row["slug"] or "").lower() if row is not None else ""
        if row is None or not check(conn, row, viewer) or not kinds.valid_name(kind, slug):
            raise ApiError(404, "not_found")
        return slug
    if kind == kinds.LINE:
        line = places.line_row(conn, item_id)
        listed = places.list_row(conn, str(line["list_id"])) if line is not None else None
        slug = str(listed["slug"] or "").lower() if listed is not None else ""
        if listed is None or not places.may_view_list(conn, listed, viewer) or not kinds.SHORT_RE.fullmatch(slug):
            raise ApiError(404, "not_found")
        text = str(line["text"] or "").strip()
        short = registry.mint(conn, kind=kind, target_id=item_id, owner="", title=(text.splitlines()[0] if text else title))
        return f"{slug}/{short}"
    if kind == kinds.FILE and ".." in item_id.replace("\\", "/").split("/"):
        raise ApiError(400, "bad_request", "id")
    return registry.mint(conn, kind=kind, target_id=item_id, account_id=account, owner=viewer, title=title)


class NamesHandler(_RefsHandler):
    def post(self) -> None:
        body = self.json_body()
        kind = body.get("kind")
        if not isinstance(kind, str) or kind not in kinds.KINDS:
            raise ApiError(400, "bad_request", "kind")
        item_id = body.get("id")
        if not isinstance(item_id, str) or not item_id.strip() or len(item_id) > 4096:
            raise ApiError(400, "bad_request", "id")
        account = body.get("accountId")
        if account is not None and (not isinstance(account, str) or len(account) > 256):
            raise ApiError(400, "bad_request", "accountId")
        title = _text(body.get("title"), registry.TITLE_MAX)
        viewer = self.username

        def work(conn: Any) -> dict[str, str]:
            name = name_for(conn, viewer, kind, item_id.strip() if kind != kinds.FILE else item_id.strip("/"), account or "", title)
            shown = kinds.LIST if kind == kinds.LINE else kind
            return {"kind": kind, "name": name, "token": kinds.SIGNS[shown] + name}

        self.run(work)


class LinkedHandler(_RefsHandler):
    def get(self) -> None:
        kind, name = self.kind_name(self.get_query_argument("kind", ""), self.get_query_argument("name", ""))
        viewer = self.username
        self.run(lambda conn: {"places": [self.for_app(place) for place in uses.linked_from(conn, viewer, kind, name)]})


# --------------------------------------------------------------------------- uses


class UsesHandler(_RefsHandler):
    def post(self) -> None:
        body = self.json_body()
        place = body.get("place")
        if not isinstance(place, dict):
            raise ApiError(400, "bad_request", "place")
        place_kind, place_id = place.get("kind"), place.get("id")
        if place_kind not in places.REPORTED:
            raise ApiError(400, "bad_request", "place")
        if not isinstance(place_id, str) or not place_id or len(place_id) > 400 or any(ord(c) < 32 for c in place_id):
            raise ApiError(400, "bad_request", "place")
        message = place.get("message")
        if message is not None:
            if place_kind != places.CHAT or not isinstance(message, str) or not _ID_RE.match(message):
                raise ApiError(400, "bad_request", "message")
            place_id = f"{place_id.split('/', 1)[0]}/{message}"
        title = _text(place.get("title"), 300)
        raw_tokens = body.get("tokens")
        if not isinstance(raw_tokens, list) or len(raw_tokens) > 200:
            raise ApiError(400, "bad_request", "tokens")
        wanted = tokens.from_body(raw_tokens)
        # Written out ("$$groceries"), as builder G's e2ee lists send them.
        wanted += [one for one in (uses.one_token(t) for t in e2ee.tokens(raw_tokens) or []) if one]
        audience = body.get("audience")
        if audience is not None:
            if place_kind not in places.AUDIENCE_KINDS or not isinstance(audience, list) or len(audience) > 1000:
                raise ApiError(400, "bad_request", "audience")
            audience = [a.strip() for a in audience if isinstance(a, str) and 0 < len(a.strip()) <= 128]
        author = self.username

        def work(conn: Any) -> dict[str, Any]:
            if place_kind == places.CHAT and not places.in_chat(author, place_id.split("/", 1)[0]):
                raise ApiError(403, "forbidden", "not_in_place")
            others = uses.authors_of(conn, place_kind, place_id) - {author}
            if others:
                raise ApiError(403, "forbidden", "not_author")
            changed = uses.set_uses(
                conn, place_kind=place_kind, place_id=place_id, place_title=title, author=author,
                audience=audience if place_kind in places.AUDIENCE_KINDS else None, text_or_tokens=wanted,
            )
            pairs = lambda items: [{"kind": k, "name": n} for k, n in items]  # noqa: E731
            return {"ok": True, "added": pairs(changed["added"]), "removed": pairs(changed["removed"])}

        self.run(work)


# --------------------------------------------------------------------------- shares


def _share_id(value: str) -> str:
    if not re.fullmatch(r"sh_[0-9a-f]{20}", value or ""):
        raise ApiError(404, "not_found")
    return value


class SharesHandler(_RefsHandler):
    max_body_bytes = 16 * 1024 * 1024

    def post(self) -> None:
        body = self.json_body()
        kind, name = self.kind_name(body.get("kind"), body.get("name"))
        place = body.get("place")
        if not isinstance(place, dict) or not isinstance(place.get("kind"), str) or not isinstance(place.get("id"), str):
            raise ApiError(400, "bad_request", "place")
        if place["kind"] == places.PERSON:
            raise ApiError(400, "bad_request", "place")
        files = body.get("files")
        inline: list[tuple[int, bytes]] = []
        if files is not None:
            if not isinstance(files, list) or len(files) > shares.MAX_ATTACHMENTS:
                raise ApiError(400, "bad_request", "files")
            for item in files:
                if not isinstance(item, dict) or not isinstance(item.get("index"), int) or not isinstance(item.get("data"), str):
                    raise ApiError(400, "bad_request", "files")
                try:
                    inline.append((item["index"], base64.b64decode(item["data"], validate=True)))
                except (binascii.Error, ValueError):
                    raise ApiError(400, "bad_request", "files") from None
        owner = self.username

        def work(conn: Any) -> dict[str, Any]:
            row = shares.create(conn, owner=owner, kind=kind, name=name, place_kind=place["kind"], place_id=place["id"],
                                snapshot=body.get("snapshot"))
            for index, data in inline:
                row = shares.get(conn, str(row["id"])) or row
                shares.store_file(conn, row, index, data)
            fresh = shares.get(conn, str(row["id"])) or row
            return {"id": str(fresh["id"]), "share": shares.public(fresh, conn)}

        self.run(work, status=201)


class ShareHandler(_RefsHandler):
    def get(self, share_id: str) -> None:
        share_id = _share_id(share_id)
        viewer = self.username

        def work(conn: Any) -> dict[str, Any]:
            row = shares.get(conn, share_id)
            if not shares.may_see(conn, viewer, row):
                raise ApiError(404, "not_found")
            return self.for_app(shares.public(row, conn))

        self.run(work)

    def delete(self, share_id: str) -> None:
        share_id = _share_id(share_id)
        owner = self.username

        def work(conn: Any) -> dict[str, Any]:
            row = shares.get(conn, share_id)
            if row is None or str(row["owner"]) != owner:
                raise ApiError(404, "not_found")
            shares.delete(conn, row)
            return {"deleted": True}

        self.run(work)


class ShareFileHandler(_RefsHandler):
    max_body_bytes = shares.MAX_COPY_BYTES + 1024

    async def get(self, share_id: str, index: str) -> None:
        share_id = _share_id(share_id)
        viewer = self.username
        conn = _conn()
        try:
            row = shares.get(conn, share_id)
            if not shares.may_see(conn, viewer, row):
                raise ApiError(404, "not_found")
            found = shares.file_to_serve(row, int(index), viewer, conn)
        finally:
            conn.close()
        if found is None:
            raise ApiError(404, "not_found")
        path, content_type, filename = found
        inline = bool(_INLINE.match(content_type))
        self.set_header("Content-Type", content_type if inline else "application/octet-stream")
        disposition = "inline" if inline else "attachment"
        self.set_header("Content-Disposition", f"{disposition}; filename*=UTF-8''{quote(filename, safe='')}")
        self.set_header("Cache-Control", "private, no-store")
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header("Content-Security-Policy", "default-src 'none'; sandbox")
        try:
            with open(path, "rb") as handle:
                while True:
                    chunk = handle.read(CHUNK)
                    if not chunk:
                        break
                    self.write(chunk)
                    await self.flush()
        except tornado.iostream.StreamClosedError:
            return
        except OSError:
            raise ApiError(404, "not_found") from None
        self.finish()

    def put(self, share_id: str, index: str) -> None:
        share_id = _share_id(share_id)
        data = self.request.body or b""
        if len(data) > shares.MAX_COPY_BYTES:
            raise ApiError(413, "too_large")
        owner = self.username

        def work(conn: Any) -> dict[str, Any]:
            row = shares.get(conn, share_id)
            if row is None or str(row["owner"]) != owner:
                raise ApiError(404, "not_found")
            return {"attachment": shares.store_file(conn, row, int(index), data)}

        self.run(work)


# --------------------------------------------------------------------------- access requests


class AskHandler(_RefsHandler):
    def post(self) -> None:
        body = self.json_body()
        kind, name = self.kind_name(body.get("kind"), body.get("name"))
        requester = self.username

        def work(conn: Any) -> dict[str, bool]:
            try:
                access.ask(conn, requester, kind, name)
            except Exception:  # noqa: BLE001 - the answer never tells what happened
                logger.warning("refs: access request failed", exc_info=True)
            return {"requested": True}

        self.run(work)


class DecideHandler(_RefsHandler):
    max_body_bytes = 4 * 1024 * 1024

    def get(self, request_id: str) -> None:
        owner = self.username

        def work(conn: Any) -> dict[str, Any]:
            row = access.get(conn, request_id)
            if row is None or str(row["owner"]) != owner:
                raise ApiError(404, "not_found")
            return access.public(conn, row)

        self.run(work)

    def post(self, request_id: str) -> None:
        body = self.json_body()
        allow = body.get("allow")
        if not isinstance(allow, bool):
            raise ApiError(400, "bad_request", "allow")
        owner = self.username
        self.run(lambda conn: access.decide(conn, owner, request_id, allow, snapshot=body.get("snapshot")))


class AccessActHandler(PushActionHandler):
    """``POST {"token": "…"}`` from the service worker: Allow or Deny on the pushed request."""

    flag = FLAG
    max_body_bytes = 4096

    async def act(self, action: str, data: dict[str, Any]) -> None:
        request_id = data.get("id")
        if action not in access.ACTIONS or not isinstance(request_id, str):
            raise ApiError(400, "bad_request", "bad_action")
        conn = _conn()
        try:
            access.decide(ready(conn), self.username, request_id, action == "refs.allow")
        except access.AccessError as exc:
            raise ApiError(exc.status, exc.code, exc.detail) from None
        finally:
            conn.close()


# --------------------------------------------------------------------------- /r/<word>/<name>


def misses(conn: Any, ip: str, now: int | None = None) -> int:
    since = (now if now is not None else now_ms()) - WINDOW_S * 1000
    row = ready(conn).execute("SELECT COUNT(*) FROM ref_failures WHERE ip = ? AND at > ?", (ip, since)).fetchone()
    return int(row[0] or 0)


def note_miss(conn: Any, ip: str) -> None:
    rows = ready(conn)
    now = now_ms()
    rows.execute("DELETE FROM ref_failures WHERE ip = ? AND at <= ?", (ip, now - WINDOW_S * 1000))
    rows.execute("INSERT INTO ref_failures (ip, at) VALUES (?, ?)", (ip, now))
    rows.commit()


def prune_misses(conn: Any) -> None:
    rows = ready(conn)
    rows.execute("DELETE FROM ref_failures WHERE at <= ?", (now_ms() - WINDOW_S * 1000,))
    rows.commit()


_PAGE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>{label}</title>
<meta property="og:title" content="{label}">
<meta property="og:description" content="Sign in to Aird to open it.">
<meta property="og:site_name" content="Aird">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="{label}">
<meta http-equiv="refresh" content="0; url={login}">
</head>
<body>
<p>{label}. <a href="{login}">Sign in to Aird to open it.</a></p>
</body>
</html>
"""


class RefPageHandler(BaseHandler):
    """``GET /r/<word>/<name>``: a reference as a link, for mail and anywhere outside Aird.

    * Signed in: the web app's page (its route ``/r/:word/:name`` shows the
      item, "Only Ravi can open this" with Ask for access, or "Deleted").
    * Signed out: a tiny page whose link preview says only the kind ("An Aird
      list"), never a title, and which sends the person to sign in and back.
    * Loading it changes nothing: link previews and safety scanners that fetch
      it don't open anything or ask for access. Only a miss is written down
      (a name that isn't there, or isn't for you), per IP address; after
      :data:`MISS_LIMIT` misses in :data:`WINDOW_S` seconds the address gets
      429 for a while.
    """

    def shell_eligible(self) -> bool:
        # This handler answers its own page loads (it counts misses first).
        return False

    def check_xsrf_cookie(self) -> None:
        return None

    def _plain(self, status: int, text: str, *, retry_after: int | None = None) -> None:
        self.set_status(status)
        self.set_header("Content-Type", "text/plain; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        if retry_after is not None:
            self.set_header("Retry-After", str(retry_after))
        self.finish(text)

    def _login_url(self) -> str:
        from aird.next.shell import _login_redirect  # noqa: PLC2701 - the same sign-in-and-back as other pages

        return _login_redirect(self)

    def get(self, word: str, name: str) -> None:
        if not flags.enabled(FLAG):
            self._plain(404, "Not found")
            return
        kind = word if word in kinds.KINDS else ""
        from aird.core.security import client_ip_of

        # Behind the edge proxy every visitor arrives from loopback: the proxy's X-Forwarded-For says who.
        ip = client_ip_of(self.request) or "unknown"
        conn = shares_conn()
        if conn is None:
            self._plain(503, "Unavailable")
            return
        try:
            if misses(conn, ip) >= MISS_LIMIT:
                self._plain(429, "Too many links that lead nowhere. Try again in a few minutes.", retry_after=WINDOW_S)
                return
            viewer = get_username_string_for_db(self) or ""
            if not kind or not kinds.valid_name(kind, name):
                note_miss(conn, ip)
                self._plain(404, "Not found")
                return
            if viewer:
                answer = resolve.resolve_one(conn, viewer, kind, name)
                if answer["state"] != "ok":
                    note_miss(conn, ip)
            elif not resolve.exists(conn, kind, name):
                note_miss(conn, ip)
        finally:
            conn.close()
        if viewer:
            from aird.next import shell

            shell.serve_page(self)
            return
        self.set_header("Content-Type", "text/html; charset=utf-8")
        self.set_header("Cache-Control", "no-store")
        self.set_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
        label = html.escape(kinds.LABELS[kind])
        self.finish(_PAGE.format(label=label, login=html.escape(self._login_url(), quote=True)))


def routes() -> list[tuple[str, type]]:
    from aird.next.refs.hub import HubHandler  # a person's peek as a hub (its own module)

    share = r"([A-Za-z0-9_-]{1,40})"
    words = "|".join(kinds.KINDS)
    return [
        (r"/api/refs/hub/([^/?#]{1,128})", HubHandler),
        (r"/api/refs/resolve", ResolveHandler),
        (r"/api/refs/names", NamesHandler),
        (r"/api/refs/linked", LinkedHandler),
        (r"/api/refs/uses", UsesHandler),
        (r"/api/refs/shares", SharesHandler),
        (rf"/api/refs/shares/{share}", ShareHandler),
        (rf"/api/refs/shares/{share}/files/([0-9]{{1,3}})", ShareFileHandler),
        (r"/api/refs/access", AskHandler),
        (r"/api/refs/access/act", AccessActHandler),
        (r"/api/refs/access/(ar_[0-9a-f]{16})", DecideHandler),
        (rf"/r/({words}|[^/]{{1,40}})/([^/?#]{{1,200}}(?:/[^/?#]{{1,200}})?)/?", RefPageHandler),
    ]
