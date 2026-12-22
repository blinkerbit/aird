"""A person added to a list gets it as a card in their direct chat with the author, once."""

from __future__ import annotations

import sqlite3
from unittest.mock import MagicMock, patch

import pytest

from aird.plugins.lists import handlers


@pytest.fixture
def conn():
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE list_participants (list_id TEXT, username TEXT, UNIQUE(list_id, username))")
    db.executemany("INSERT INTO list_participants VALUES ('L1', ?)", [("test",), ("manashwini",), ("lee",)])
    yield db
    db.close()


def _run(conn, before, dms):
    handler = MagicMock()
    with patch.object(handlers, "is_chat_enabled", return_value=True), patch.object(
        handlers.lists_db, "list_detail", return_value={"title": "Groceries"}
    ), patch.object(handlers.lists_db, "list_snapshot", return_value={}), patch.object(
        handlers.chat_db, "resolve_user_id", return_value=1
    ), patch.object(
        handlers.chat_db, "find_dm_conversation", side_effect=lambda _me, peer: dms.get(peer)
    ), patch.object(handlers, "share_card_to_conversation") as post:
        handlers._announce_to_new_people(handler, conn, "L1", "test", before)
    return post


def test_only_new_people_with_a_direct_chat_get_the_card(conn):
    post = _run(conn, {"test", "lee"}, {"manashwini": "c1"})
    assert [c.kwargs["conversation_id"] for c in post.call_args_list] == ["c1"]
    assert post.call_args.kwargs["kind"] == "list"


def test_nobody_new_posts_nothing(conn):
    assert _run(conn, {"test", "manashwini", "lee"}, {"manashwini": "c1"}).call_count == 0


def test_no_direct_chat_means_no_new_conversation(conn):
    assert _run(conn, {"test"}, {}).call_count == 0


def test_a_direct_chat_lists_what_both_people_are_on():
    from aird.plugins.collab import refs

    db = sqlite3.connect(":memory:")
    db.executescript(
        """
        CREATE TABLE collab_lists (id TEXT, organizer TEXT, created_at TEXT);
        CREATE TABLE list_participants (list_id TEXT, username TEXT);
        CREATE TABLE polls (id TEXT, organizer TEXT, created_at TEXT);
        CREATE TABLE poll_participants (poll_id TEXT, username TEXT);
        INSERT INTO collab_lists VALUES ('shared','test','1'), ('mine','test','2'), ('theirs','manashwini','3');
        INSERT INTO list_participants VALUES ('shared','manashwini'), ('shared','test'), ('mine','test');
        """
    )
    with patch.object(refs, "_detail", side_effect=lambda _c, _k, i, _u: {"id": i, "title": i}):
        found = refs.direct_shared(db, "test", "manashwini")
    assert [r["id"] for r in found] == ["shared"]


def test_deleting_a_chat_message_gives_back_only_chat_stored_files():
    from aird.plugins.chat.handlers import _stored_bytes

    message = {
        "sender_username": "ana",
        "metadata": {
            "attachments": [
                {"owner_username": "ana", "owner_rel": ".aird-chats/c/x/a.apk", "size_bytes": 70},
                {"owner_username": "ana", "owner_rel": "Documents/b.pdf", "size_bytes": 5},
                {"owner_username": "ben", "owner_rel": ".aird-chats/c/x/c.png", "size_bytes": 3},
            ]
        },
    }
    assert _stored_bytes(message) == {"ana": 70, "ben": 3}


def test_deleting_a_conversation_store_frees_the_bytes(tmp_path, monkeypatch):
    import aird.plugins.chat.files as files

    home = tmp_path / "ana"
    conv_dir = home / ".aird-chats" / "c" / "conv1"
    conv_dir.mkdir(parents=True)
    (conv_dir / "a.apk").write_bytes(b"x" * 100)
    (conv_dir / "b.png").write_bytes(b"y" * 23)
    monkeypatch.setattr(files, "user_home_for_username", lambda name: str(home))

    freed = files.delete_conversation_store("ana", "conv1")
    assert freed == 123
    assert not conv_dir.exists()
    # Second call is a no-op: nothing left to free.
    assert files.delete_conversation_store("ana", "conv1") == 0


def test_conversation_store_dir_rejects_a_crafted_id(tmp_path, monkeypatch):
    import aird.plugins.chat.files as files

    monkeypatch.setattr(files, "user_home_for_username", lambda name: str(tmp_path))
    for bad in ("../../etc", "a/b", "..", ""):
        try:
            files.conversation_store_dir("ana", bad)
            raised = False
        except ValueError:
            raised = True
        assert raised, bad
