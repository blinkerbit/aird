"""Groups and automatic tags: a fresh Aird database in a temp folder, real chat mailboxes, a few people.

Nothing here reaches the network (Authentik is faked) or the real database.
"""

from __future__ import annotations

import json
import os
import sqlite3
import uuid
from collections.abc import Iterator
from contextlib import ExitStack
from typing import Any
from unittest import mock

import aird.constants as constants

PEOPLE = ("alice", "bob", "carol", "dave", "erin")


class Env:
    """One test's world: ``db`` (Aird's and the collab tables in one file), homes under ``root``."""

    def __init__(self, root: str, db: sqlite3.Connection) -> None:
        self.root = root
        self.db = db

    # ------------------------------------------------------------------ chats

    def connect(self, left: str, right: str) -> str:
        from aird.plugins.chat import db as chat_db

        left_id = chat_db.resolve_user_id(self.db, left)
        right_id = chat_db.resolve_user_id(self.db, right)
        conv = chat_db.find_dm_conversation(left, right) or chat_db.create_dm_conversation(self.db, left_id, right_id)
        chat_db.respond_to_request(actor=left, conversation_id=conv, action="accept")
        chat_db.respond_to_request(actor=right, conversation_id=conv, action="accept")
        return conv

    def group(self, title: str = "Family", members: tuple[str, ...] = ("bob", "carol"), *, pending: tuple[str, ...] = (), by: str = "alice") -> str:
        from aird.plugins.chat import db as chat_db

        for name in PEOPLE:
            if name != by:
                self.connect(by, name)
        conv = chat_db.create_group_conversation(self.db, creator_username=by, title=title, member_usernames=list(members) + list(pending))
        for name in members:
            chat_db.respond_to_request(actor=name, conversation_id=conv, action="accept")
        self.forget()
        return conv

    def join(self, conv: str, name: str, *, accept: bool = True, by: str = "alice") -> None:
        from aird.plugins.chat import db as chat_db

        chat_db.add_member(self.db, actor=by, conversation_id=conv, username=name)
        if accept:
            chat_db.respond_to_request(actor=name, conversation_id=conv, action="accept")
        self.forget()

    def accept(self, conv: str, name: str) -> None:
        from aird.plugins.chat import db as chat_db

        chat_db.respond_to_request(actor=name, conversation_id=conv, action="accept")
        self.forget()

    def leave(self, conv: str, name: str, *, by: str | None = None) -> None:
        from aird.plugins.chat import db as chat_db

        chat_db.remove_member(actor=by or name, conversation_id=conv, username=name)
        self.forget()

    def delete_chat(self, conv: str, by: str = "alice") -> None:
        from aird.plugins.chat import db as chat_db

        chat_db.delete_conversation(by, conv, self.db)
        self.forget()

    def forget(self) -> None:
        from aird.next.tags import groups
        from aird.plugins.collab import chat_access

        chat_access.forget_members()
        groups.forget()

    def message(self, owner: str, conv: str, *, sender: str, meta: dict[str, Any], created: str, title: str = "Family", kind: str = "group") -> str:
        """A chat record in *owner*'s mailbox, as the chat writes them (for the past-items job)."""
        from aird.plugins.chat.mailbox import mailbox

        message_id = uuid.uuid4().hex
        with mailbox(owner) as box:
            box.conn.execute(
                "INSERT OR IGNORE INTO conversations (id, kind, title, muted, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)",
                (conv, kind, title, created, created),
            )
            box.conn.execute(
                "INSERT INTO messages (id, conversation_id, sender_username, sender_id, msg_type, body, metadata_json, created_at) VALUES (?,?,?,?,?,?,?,?)",
                (message_id, conv, sender, 1, "file", "", json.dumps(meta), created),
            )
            box.conn.commit()
        return message_id

    # ------------------------------------------------------------------ tags and files

    def tag(self, name: str, owner: str = "alice", people: tuple[str, ...] = ()) -> int:
        from aird.db import user_tags

        made = user_tags.create_tag(self.db, owner_username=owner, name=name, members=list(people))
        assert made, name
        return int(made["id"])

    def link(self, tag_id: int, kind: str, key: str) -> None:
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO user_tag_links (tag_id, kind, resource_key) VALUES (?,?,?)", (tag_id, kind, key))

    def files_of(self, username: str) -> str:
        from aird.core.bulk.paths import user_root_for_username

        return user_root_for_username(username)

    def write(self, username: str, rel: str, data: bytes = b"x") -> str:
        path = os.path.join(self.files_of(username), *rel.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def notes(self, username: str, kind: str = "tags.group") -> list[dict[str, Any]]:
        rows = self.db.execute("SELECT * FROM notifications WHERE username = ? AND kind = ? ORDER BY created_at", (username, kind)).fetchall()
        return [dict(row) for row in rows]


def open_env(tmp_path: Any) -> Iterator[Env]:
    from aird.db import init_db
    from aird.db.users import create_user
    from aird.next.core.settings import ensure_schema as settings_schema
    from aird.next.notifications.store import ensure_schema as notifications_schema
    from aird.next.tags import groups
    from aird.plugins.chat.mailbox import reset_pool
    from aird.plugins.collab import chat_access
    from aird.plugins.collab.schema import ensure_collab_schema

    root = str(tmp_path / "root")
    os.makedirs(root, exist_ok=True)
    path = str(tmp_path / "aird.sqlite3")
    reset_pool()
    with ExitStack() as stack:
        stack.enter_context(mock.patch.object(constants, "ROOT_DIR", root))
        stack.enter_context(mock.patch.object(constants, "MULTI_USER", True))
        stack.enter_context(mock.patch.object(constants, "DB_PATH", path))
        stack.enter_context(mock.patch.object(chat_access, "_chat_on", return_value=True))
        stack.enter_context(mock.patch("aird.next.notifications.live.changed", lambda *_a, **_k: None))
        # Authentik is never asked in these tests unless a test fakes it.
        stack.enter_context(mock.patch.object(groups, "_org_configured", return_value=False))
        db = sqlite3.connect(path, check_same_thread=False)
        db.row_factory = sqlite3.Row
        stack.callback(db.close)
        init_db(db)
        ensure_collab_schema(db)
        settings_schema(db)
        notifications_schema(db)
        for name in PEOPLE:
            create_user(db, name, "secret", role="admin" if name == "erin" else "user")
        db.commit()
        env = Env(root, db)
        env.forget()
        try:
            yield env
        finally:
            env.forget()
            reset_pool()
