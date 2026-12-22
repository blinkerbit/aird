"""References tests: a fresh Aird database and homes, a few people, a fake chat and fake groups, everything sent recorded.

Nothing here reaches a real person: pushes, toasts and live frames are
recorded instead of sent, and the database and files are temporary.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
from types import SimpleNamespace
from typing import Any
from unittest import mock

import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import flags

XSRF = "0123456789abcdef0123456789abcdef"
#: ana, ben, cleo and dee are on Aird; eve's account is switched off.
PEOPLE = ("ana", "ben", "cleo", "dee", "eve")
FLAGS_ON = {"references", "lists", "polls", "meet", "storage_quotas"}


def prepare_database(path: str) -> None:
    from aird.db import init_db
    from aird.next.core import settings
    from aird.next.notifications import store
    from aird.next.refs import ensure_schema
    from aird.plugins.collab.schema import ensure_collab_schema

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        init_db(conn)
        ensure_collab_schema(conn)
        settings.ensure_schema(conn)
        store.ensure_schema(conn)
        ensure_schema(conn)
        for name in PEOPLE:
            conn.execute(
                "INSERT INTO users (username, password_hash, role, created_at, active) VALUES (?,?,?,?,?)",
                (name, "-", "user", "2026-01-01T00:00:00+00:00", 0 if name == "eve" else 1),
            )
        conn.commit()
    finally:
        conn.close()


class World:
    """Patches for one test: the database, homes, flags, chats, groups and every outgoing message."""

    def __init__(self) -> None:
        from aird.next.refs import schema

        self.tmp = tempfile.mkdtemp(prefix="aird-refs-")
        self.path = os.path.join(self.tmp, "aird.sqlite3")
        self.root = os.path.join(self.tmp, "root")
        os.makedirs(self.root)
        prepare_database(self.path)
        schema.forget_ready()
        self.flags_on = set(FLAGS_ON)
        #: conversation id -> accepted members
        self.chats: dict[str, set[str]] = {}
        self.chat_titles: dict[str, str] = {}
        #: group id -> members; None means "no groups package"
        self.groups: dict[str, set[str]] | None = None
        self.published: list[tuple[str, str, dict[str, str]]] = []
        self.notified: list[dict[str, Any]] = []
        self.delivered: list[dict[str, Any]] = []
        self.pushed: list[dict[str, Any]] = []
        self._patches: list[Any] = []

    # -- fakes

    def _member_convs(self, username: str, conversation_ids: Any) -> set[str]:
        return {cid for cid in conversation_ids if username in self.chats.get(cid, set())}

    def _conversation_of(self, viewer: str, conversation_id: str) -> dict[str, Any] | None:
        members = self.chats.get(conversation_id)
        if not members or viewer not in members:
            return None
        return {"id": conversation_id, "kind": "group", "title": self.chat_titles.get(conversation_id, ""), "members": sorted(members)}

    def _groups_module(self) -> Any:
        if self.groups is None:
            return None
        groups = self.groups
        return SimpleNamespace(
            members=lambda conn, gid, via=None: set(groups.get(gid, set())),
            groups_of=lambda conn, username: {gid for gid, names in groups.items() if username in names},
            tag_ids_for=lambda conn, username: {
                int(r[0]) for r in conn.execute("SELECT tag_id FROM user_tag_members WHERE username = ?", (username,)).fetchall()
            },
        )

    def start(self) -> None:
        def publish(username: str, topic: str, changed: Any, *, account_id: Any = None) -> bool:
            self.published.append((username, topic, dict(changed)))
            return True

        def notify(username: str, **fields: Any) -> str:
            self.notified.append({"username": username, **fields})
            return "nid"

        def deliver(**fields: Any) -> str:
            self.delivered.append(fields)
            return "id"

        def enqueue(**fields: Any) -> bool:
            self.pushed.append(fields)
            return True

        for patcher in (
            mock.patch.object(constants, "DB_PATH", self.path),
            mock.patch.object(constants, "ROOT_DIR", self.root),
            mock.patch.object(constants, "MULTI_USER", True),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.next.live.publish_state", publish),
            mock.patch("aird.next.live.notify", notify),
            mock.patch("aird.notifications.engine.deliver", deliver),
            mock.patch("aird.notifications.engine.enqueue_push", enqueue),
            mock.patch("aird.plugins.collab.chat_access.member_convs", self._member_convs),
            mock.patch("aird.plugins.collab.chat_access.conversation_of", self._conversation_of),
            mock.patch("aird.next.refs.people.groups_module", self._groups_module),
            mock.patch("aird.plugins.collab.live.notify_changed", lambda *a, **k: None),
        ):
            patcher.start()
            self._patches.append(patcher)

    def stop(self) -> None:
        for patcher in reversed(self._patches):
            patcher.stop()
        self._patches.clear()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn


# --------------------------------------------------------------------------- making things


def make_list(conn: sqlite3.Connection, owner: str = "ana", title: str = "Groceries", *, private: bool = True,
              people: list[str] | None = None, lines: tuple[str, ...] = ()) -> dict[str, Any]:
    from aird.plugins.collab import lists_db

    made = lists_db.create_list(conn, organizer=owner, title=title, kind="todo", visibility="private" if private else "public",
                                items=[{"text": text} for text in lines], participants=people or [])
    return lists_db.list_detail(conn, made["id"], owner)


def make_poll(conn: sqlite3.Connection, owner: str = "ana", question: str = "Trip dates?", *, private: bool = True,
              people: list[str] | None = None, closes_at: str | None = None) -> dict[str, Any]:
    from aird.plugins.collab import polls_db

    made = polls_db.create_poll(conn, organizer=owner, question=question, visibility="private" if private else "public",
                                allow_multi=False, options=["Fri", "Sat"], participants=people or [])
    if closes_at:
        conn.execute("UPDATE polls SET closes_at = ? WHERE id = ?", (closes_at, made["id"]))
        conn.commit()
    return polls_db.get_poll(conn, made["id"])


def make_meet(conn: sqlite3.Connection, owner: str = "ana", title: str = "Standup", *, private: bool = True,
              people: list[str] | None = None) -> dict[str, Any]:
    from aird.plugins.collab import meet_db

    return meet_db.create_meet(conn, organizer=owner, title=title, visibility="private" if private else "public",
                               participants=people or [])


def make_tag(conn: sqlite3.Connection, owner: str, name: str, members: tuple[str, ...] = ()) -> int:
    cur = conn.execute(
        "INSERT INTO user_tags (owner_username, name, color, access, created_at) VALUES (?,?,?,?,?)",
        (owner, name, "#6366f1", "read", "2026-01-01T00:00:00+00:00"),
    )
    tag_id = int(cur.lastrowid)
    for member in members:
        conn.execute("INSERT INTO user_tag_members (tag_id, username) VALUES (?,?)", (tag_id, member))
    conn.commit()
    return tag_id


def write_file(world: World, owner: str, rel: str, data: bytes = b"hello") -> str:
    from aird.core.bulk.paths import user_root_for_username

    root = user_root_for_username(owner)
    full = os.path.join(root, *rel.split("/"))
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "wb") as handle:
        handle.write(data)
    return full


def notifications(conn: sqlite3.Connection, username: str, kind: str | None = None) -> list[sqlite3.Row]:
    sql = "SELECT * FROM notifications WHERE username = ?"
    args: list[Any] = [username]
    if kind:
        sql += " AND kind = ?"
        args.append(kind)
    return conn.execute(sql + " ORDER BY created_at", args).fetchall()


def used(conn: sqlite3.Connection, username: str) -> int:
    return int(conn.execute("SELECT COALESCE(used_bytes, 0) FROM users WHERE username = ?", (username,)).fetchone()[0])


# --------------------------------------------------------------------------- HTTP


class _TestAuth:
    """Signed in as the X-Test-User header."""

    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class RefsHttpTest(tornado.testing.AsyncHTTPTestCase):
    """Base class: ``self.call(path, method, body, user=…)`` against the refs routes."""

    def setUp(self):
        self.world = World()
        self.world.start()
        self.addCleanup(self.world.stop)
        self.db = self.world.connect()
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        from aird.next.refs import routes

        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db,
                                       login_url="/login")

    def raw(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana",
            headers: dict[str, str] | None = None):
        sent = {"Accept": "application/json", **(headers or {})}
        if user:
            sent["X-Test-User"] = user
        if method not in ("GET", "HEAD", "DELETE") or body is not None:
            sent["Cookie"] = f"_xsrf={XSRF}"
            sent["X-XSRFToken"] = XSRF
            if not isinstance(body, bytes):
                body = json.dumps(body if body is not None else {})
        elif method == "DELETE":
            sent["Cookie"] = f"_xsrf={XSRF}"
            sent["X-XSRFToken"] = XSRF
        return self.fetch(path, method=method, body=body, headers=sent, follow_redirects=False, raise_error=False,
                          allow_nonstandard_methods=True)

    def call(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana", expect: int | None = None) -> Any:
        response = self.raw(path, method, body, user=user)
        data = json.loads(response.body) if response.body and response.headers.get("Content-Type", "").startswith("application/json") else response.body
        if expect is not None:
            assert response.code == expect, (response.code, data)
        return data
