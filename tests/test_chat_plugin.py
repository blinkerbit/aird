"""Tests for the optional direct messages plugin."""

from __future__ import annotations

import os
import sqlite3
from unittest.mock import MagicMock, patch

import pytest

from aird.db import init_db
from aird.db.users import create_user
from aird.plugins.chat import chat_library_available, is_chat_enabled
from aird.plugins.chat.files import chat_share_rel_path, copy_chat_file_to_both, copy_to_recipient_share
from aird.plugins.chat.mailbox import MAX_PINS, reset_pool
from aird.plugins.chat.sanitize import sanitize_chat_html


@pytest.fixture
def chat_env(tmp_path):
    reset_pool()
    conn = sqlite3.connect(":memory:")
    init_db(conn)
    create_user(conn, "alice", "secret", role="user")
    create_user(conn, "bob", "secret", role="user")
    create_user(conn, "carol", "secret", role="user")
    with (
        patch("aird.constants.ROOT_DIR", str(tmp_path)),
        patch("aird.constants.MULTI_USER", True),
    ):
        yield conn
        reset_pool()
        conn.close()


def _connect(chat_env, left: str, right: str) -> None:
    """Both people accept a direct chat, which a group add requires."""
    from aird.plugins.chat import db as chat_db

    left_id = chat_db.resolve_user_id(chat_env, left)
    right_id = chat_db.resolve_user_id(chat_env, right)
    assert left_id is not None and right_id is not None
    conv = chat_db.find_dm_conversation(left, right) or chat_db.create_dm_conversation(
        chat_env, left_id, right_id
    )
    chat_db.respond_to_request(actor=left, conversation_id=conv, action="accept")
    chat_db.respond_to_request(actor=right, conversation_id=conv, action="accept")


def test_sanitize_strips_script():
    if not chat_library_available():
        pytest.skip("bleach not installed")
    dirty = "<p>hi</p><script>alert(1)</script>"
    clean = sanitize_chat_html(dirty)
    assert "<script" not in clean
    assert "hi" in clean


def test_sanitize_keeps_rich_text_lists_and_tables():
    if not chat_library_available():
        pytest.skip("bleach not installed")
    body = (
        '<strong>b</strong> <em>i</em> <u>u</u> <s>s</s> <code>c</code> <a href="https://x.example" onclick="x()">l</a><br>'
        "<ul><li>one</li></ul><ol><li>two</li></ol>"
        '<table style="color:red"><thead><tr><th>A</th></tr></thead><tbody><tr><td class="xl65">1</td></tr></tbody></table>'
    )
    assert sanitize_chat_html(body) == (
        '<strong>b</strong> <em>i</em> <u>u</u> <s>s</s> <code>c</code> <a href="https://x.example">l</a><br>'
        "<ul><li>one</li></ul><ol><li>two</li></ol>"
        "<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>"
    )


def test_sanitize_normalises_old_tags_and_keeps_links_safe():
    if not chat_library_available():
        pytest.skip("bleach not installed")
    assert sanitize_chat_html("<b>x</b><i>y</i><del>z</del><strike>w</strike>") == "<strong>x</strong><em>y</em><s>z</s><s>w</s>"
    assert sanitize_chat_html('<a href="javascript:alert(1)">bad</a>') == "<a>bad</a>"
    assert sanitize_chat_html('<a href="mailto:a@x.example" title="t">m</a>') == '<a href="mailto:a@x.example" title="t">m</a>'
    assert sanitize_chat_html('<span style="color:red">t</span><img src=x onerror=y>h') == "th"
    # Plain text that happens to contain "<b" stays text.
    assert sanitize_chat_html("a < b") == "a &lt; b"


def test_plain_text_keeps_lists_and_table_cells_apart():
    if not chat_library_available():
        pytest.skip("bleach not installed")
    from aird.plugins.chat.sanitize import plain_preview, plain_text

    body = "Plan:<ul><li>milk</li><li><strong>bread</strong></li></ul><table><tr><th>Name</th><th>Qty</th></tr><tr><td>Tea</td><td>2</td></tr></table>"
    assert plain_text(body) == "Plan:\n• milk\n• bread\nName | Qty\nTea | 2"
    assert plain_preview(body) == "Plan: • milk • bread Name | Qty Tea | 2"
    assert plain_preview("one<br>two") == "one two"
    assert plain_preview("x" * 200, 10) == "x" * 9 + "…"


def test_dm_dedup(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    c1 = chat_db.create_dm_conversation(chat_env, a, b)
    c2 = chat_db.create_dm_conversation(chat_env, b, a)
    assert c1 == c2
    assert chat_db.find_dm_conversation("alice", "bob") == c1
    assert chat_db.user_in_conversation("bob", c1)


def test_list_conversations_unread(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="text",
        body="<p>hello</p>",
    )
    convos = chat_db.list_conversations(chat_env, "bob")
    assert len(convos) == 1
    assert convos[0]["peer_username"] == "alice"
    assert convos[0]["unread"] == 1
    alice_box = chat_db.list_conversations(chat_env, "alice")
    assert alice_box[0]["unread"] == 0


def test_list_messages_after_id(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    m1 = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="one"
    )
    chat_db.insert_message(
        chat_env, username="bob", conversation_id=conv, msg_type="text", body="two"
    )
    newer = chat_db.list_messages("alice", conv, after_id=m1["id"])
    assert len(newer) == 1
    assert newer[0]["body"] == "two"
    # Unknown after_id must not fall back to the latest page (that re-fed
    # ciphertext into an open thread and wiped decrypted bubbles on wake).
    caught_up = chat_db.list_messages("alice", conv, after_id="pending-missing")
    assert caught_up == []
    assert chat_db.get_message("bob", m1["id"])["body"] == "one"


def test_message_index_finds_a_hole(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    first = chat_db.insert_message(chat_env, username="alice", conversation_id=conv, msg_type="text", body="one")
    middle = chat_db.insert_message(chat_env, username="alice", conversation_id=conv, msg_type="text", body="two")
    last = chat_db.insert_message(chat_env, username="bob", conversation_id=conv, msg_type="text", body="three")
    ids, complete = chat_db.message_index("bob", conv, since_id=first["id"], until_id=last["id"])
    assert complete
    assert [row["id"] for row in ids] == [first["id"], middle["id"], last["id"]]
    fetched = chat_db.list_messages_by_ids("bob", conv, [middle["id"], first["id"]], central=chat_env)
    assert [msg["body"] for msg in fetched] == ["two", "one"]


def test_message_fanout_same_uuid(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="hi"
    )
    assert chat_db.get_message("bob", msg["id"])["id"] == msg["id"]


def test_client_id_makes_a_retried_send_land_once(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    assert chat_db.existing_client_message("alice", conv, "send-0001") is None
    first = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="hi", client_id="send-0001"
    )
    assert first["metadata"]["client_id"] == "send-0001"
    assert chat_db.existing_client_message("alice", conv, "send-0001")["id"] == first["id"]
    # The same send id from someone else, or a malformed one, is a different message.
    assert chat_db.existing_client_message("bob", conv, "send-0001") is None
    assert chat_db.client_message_id("alice", conv, "bad id!") is None
    assert len(chat_db.list_messages("bob", conv)) == 1


def test_add_member_requires_a_connection(chat_env):
    from aird.plugins.chat import db as chat_db

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    carol = chat_db.resolve_user_id(chat_env, "carol")
    pair = chat_db.create_dm_conversation(chat_env, bob, carol)
    chat_db.respond_to_request(actor="carol", conversation_id=pair, action="accept")
    pending = chat_db.create_dm_conversation(chat_env, alice, carol)
    _connect(chat_env, "alice", "bob")
    group = chat_db.create_group_conversation(
        chat_env, creator_username="alice", title="Room", member_usernames=["bob"]
    )
    with pytest.raises(ValueError, match="connected"):
        chat_db.add_member(chat_env, actor="alice", conversation_id=group, username="carol")
    assert chat_db.get_conversation("alice", pending)["request"] == "outgoing"
    added = chat_db.add_member(chat_env, actor="bob", conversation_id=group, username="carol")
    assert added["username"] == "carol"
    names = [m["username"] for m in chat_db.get_conversation("bob", group)["members"]]
    assert names == ["alice", "bob", "carol"]


def test_create_group_requires_a_connection(chat_env):
    from aird.plugins.chat import db as chat_db

    with pytest.raises(ValueError, match="connected"):
        chat_db.create_group_conversation(
            chat_env, creator_username="alice", title="Room", member_usernames=["bob"]
        )
    assert not any(c.get("kind") == "group" for c in chat_db.list_conversations(chat_env, "bob"))
    _connect(chat_env, "alice", "bob")
    alice = chat_db.resolve_user_id(chat_env, "alice")
    carol = chat_db.resolve_user_id(chat_env, "carol")
    chat_db.create_dm_conversation(chat_env, alice, carol)
    with pytest.raises(ValueError, match="connected"):
        chat_db.create_group_conversation(
            chat_env, creator_username="alice", title="Room", member_usernames=["bob", "carol"]
        )
    assert not any(c.get("kind") == "group" for c in chat_db.list_conversations(chat_env, "carol"))
    group = chat_db.create_group_conversation(
        chat_env, creator_username="alice", title="Room", member_usernames=["bob"]
    )
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=group, msg_type="text", body="hi"
    )
    assert chat_db.get_message("alice", msg["id"])["body"] == "hi"
    assert chat_db.get_message("bob", msg["id"]) is None


def test_group_members_rename_and_set_photo(chat_env, tmp_path, monkeypatch):
    import io

    pytest.importorskip("PIL")
    from PIL import Image

    from aird.core.avatar import group_avatar_file, group_avatar_path, save_jpeg
    from aird.plugins.chat import db as chat_db

    monkeypatch.setattr("aird.constants.ROOT_DIR", str(tmp_path))
    _connect(chat_env, "alice", "bob")
    group = chat_db.create_group_conversation(
        chat_env, creator_username="alice", title="Room", member_usernames=["bob"]
    )
    chat_db.set_muted("alice", group, True)
    with pytest.raises(ValueError, match="Join the group"):
        chat_db.rename_group(actor="bob", conversation_id=group, title="Nope")
    renamed = chat_db.rename_group(actor="alice", conversation_id=group, title="  Planning  ")
    assert renamed["title"] == "Planning"
    assert renamed["muted"] is True
    assert chat_db.get_conversation("bob", group)["title"] == "Planning"
    assert renamed["avatar_url"] == ""
    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (12, 40, 90)).save(buf, format="JPEG")
    dest_err = save_jpeg(group_avatar_path(tmp_path, group), buf.getvalue())
    assert dest_err is None
    saved = group_avatar_file(tmp_path, group)
    assert saved is not None and saved.is_file()
    url = chat_db.get_conversation("alice", group)["avatar_url"]
    assert url.startswith(f"/api/chat/conversations/{group}/avatar?v=")
    chat_db.respond_to_request(actor="bob", conversation_id=group, action="accept")
    again = chat_db.rename_group(actor="bob", conversation_id=group, title="Notes")
    assert again["title"] == "Notes"
    assert chat_db.get_conversation("alice", group)["title"] == "Notes"
    assert again["avatar_url"].startswith(f"/api/chat/conversations/{group}/avatar?v=")


def test_group_of_three(chat_env):
    from aird.plugins.chat import db as chat_db

    _connect(chat_env, "alice", "bob")
    _connect(chat_env, "alice", "carol")
    conv = chat_db.create_group_conversation(
        chat_env, creator_username="alice", title="Team", member_usernames=["bob", "carol"]
    )
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    chat_db.respond_to_request(actor="carol", conversation_id=conv, action="accept")
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="hey all"
    )
    for user in ("alice", "bob", "carol"):
        got = chat_db.get_message(user, msg["id"])
        assert got is not None
        assert got["body"] == "hey all"
    listed = chat_db.list_conversations(chat_env, "carol")
    assert listed[0]["kind"] == "group"
    assert listed[0]["title"] == "Team"


def test_attach_is_link_only(chat_env, tmp_path):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import attachment_meta, owner_abs_path, store_upload

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    src = tmp_path / "alice" / "data" / "pic.png"
    src.parent.mkdir(parents=True, exist_ok=True)
    src.write_bytes(b"png-bytes")
    rel, size = store_upload(
        sender_username="alice",
        conversation_id=conv,
        source_abs=str(src),
        original_name="pic.png",
    )
    meta = attachment_meta(
        original_name="pic.png",
        owner_username="alice",
        owner_rel=rel,
        size_bytes=size,
    )
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="file",
        body="",
        metadata=meta,
    )
    owner_file = owner_abs_path("alice", rel)
    assert os.path.isfile(owner_file)
    bob_home = tmp_path / "bob"
    leaked = list(bob_home.rglob("pic.png")) if bob_home.exists() else []
    assert leaked == []
    bob_msg = chat_db.get_message("bob", msg["id"])
    assert bob_msg["metadata"]["owner_username"] == "alice"
    assert bob_msg["metadata"]["owner_rel"] == rel


def test_multi_attach_one_message(chat_env, tmp_path):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import attachment_meta, pack_attachments

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    atts = [
        attachment_meta(
            original_name="a.log",
            owner_username="alice",
            owner_rel="a.log",
            size_bytes=1,
        ),
        attachment_meta(
            original_name="b.log",
            owner_username="alice",
            owner_rel="b.log",
            size_bytes=2,
        ),
    ]
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="file",
        body="<p>hello</p>",
        metadata=pack_attachments(atts),
    )
    bob_msg = chat_db.get_message("bob", msg["id"])
    packed = bob_msg["metadata"]["attachments"]
    assert len(packed) == 2
    assert packed[0]["original_name"] == "a.log"
    assert packed[1]["original_name"] == "b.log"
    listed = chat_db.list_messages("bob", conv)
    assert len(listed) == 1
    assert listed[0]["body"] == "<p>hello</p>"


def test_save_copy_folder(chat_env, tmp_path):
    from aird.plugins.chat.files import attachment_meta, dir_tree_size, save_copy_to_data

    src = tmp_path / "alice" / "data" / "notes"
    src.mkdir(parents=True)
    (src / "a.txt").write_text("hi")
    (src / "nested").mkdir()
    (src / "nested" / "b.txt").write_text("yo")
    inbox = tmp_path / "bob" / "data" / "inbox"
    inbox.mkdir(parents=True)
    saved, size = save_copy_to_data(
        recipient_username="bob",
        source_abs=str(src),
        original_name="notes",
        dest_dir="inbox",
    )
    dest = tmp_path / "bob" / "data" / saved.replace("/", os.sep)
    assert saved.replace("\\", "/") == "inbox/notes"
    assert dest.is_dir()
    assert (dest / "a.txt").read_text() == "hi"
    assert (dest / "nested" / "b.txt").read_text() == "yo"
    assert size == dir_tree_size(str(dest))
    packed = attachment_meta(
        original_name="notes",
        owner_username="alice",
        owner_rel="notes",
        size_bytes=size,
        media_kind="folder",
    )
    assert packed["media_kind"] == "folder"


def test_save_copy_rejects_escape_and_skips_overwrite(chat_env, tmp_path):
    from aird.plugins.chat.files import save_copy_to_data

    src = tmp_path / "alice" / "data" / "pic.txt"
    src.parent.mkdir(parents=True)
    src.write_text("new")
    bob_data = tmp_path / "bob" / "data"
    bob_data.mkdir(parents=True)
    (bob_data / "pic.txt").write_text("old")
    with pytest.raises(ValueError):
        save_copy_to_data(
            recipient_username="bob",
            source_abs=str(src),
            original_name="pic.txt",
            dest_dir="../alice",
        )
    saved, _ = save_copy_to_data(
        recipient_username="bob",
        source_abs=str(src),
        original_name="pic.txt",
        dest_dir="",
    )
    assert saved.replace("\\", "/") == "pic-2.txt"
    assert (bob_data / "pic.txt").read_text() == "old"
    assert (bob_data / "pic-2.txt").read_text() == "new"


def test_attachment_meta_share_fields():
    from aird.plugins.chat.files import attachment_meta

    meta = attachment_meta(
        original_name="notes",
        owner_username="alice",
        owner_rel="notes",
        size_bytes=10,
        media_kind="folder",
        share_id="sid1",
        share_url="/shared/sid1",
    )
    assert meta["share_id"] == "sid1"
    assert meta["share_url"] == "/shared/sid1"


def test_list_shared_with_me_prefers_share_url(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import attachment_meta, pack_attachments

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    atts = [
        attachment_meta(
            original_name="folder",
            owner_username="alice",
            owner_rel="folder",
            size_bytes=99,
            media_kind="folder",
            share_id="abc",
            share_url="/shared/abc",
        ),
        attachment_meta(
            original_name="note.txt",
            owner_username="alice",
            owner_rel="note.txt",
            size_bytes=3,
        ),
    ]
    chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="file",
        metadata=pack_attachments(atts),
    )
    listed = chat_db.list_shared_with_me(chat_env, "bob")
    assert len(listed) == 2
    assert listed[0]["file_url"] == "/shared/abc"
    assert listed[0]["share_url"] == "/shared/abc"
    assert listed[1]["file_url"].endswith("/file?i=1")
    patched = chat_db.patch_attachment_share(
        actor="bob",
        conversation_id=conv,
        message_id=listed[1]["id"],
        index=1,
        share_id="xyz",
        share_url="/shared/xyz",
    )
    assert patched["metadata"]["attachments"][1]["share_url"] == "/shared/xyz"
    assert chat_db.get_message("alice", listed[1]["id"])["metadata"]["attachments"][1]["share_url"] == "/shared/xyz"


def test_try_create_chat_share_skips_uploads():
    from aird.constants import CHAT_STORE_FOLDER
    from aird.plugins.chat.handlers import _try_create_chat_share

    handler = MagicMock()
    sid, url = _try_create_chat_share(
        handler, rel_path=f"{CHAT_STORE_FOLDER}/c/x/a.txt", allowed_users=["bob"]
    )
    assert sid is None and url is None
    sid, url = _try_create_chat_share(handler, rel_path="folder", allowed_users=[])
    assert sid is None and url is None
    handler.check_access.assert_not_called()


def test_selected_attachment_download_names(chat_env, tmp_path):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import attachment_meta, pack_attachments, store_upload
    from aird.plugins.chat.handlers import selected_attachment_entries

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    one = tmp_path / "one.txt"
    two = tmp_path / "two.txt"
    one.write_text("a")
    two.write_text("bb")
    rel1, size1 = store_upload(
        sender_username="alice", conversation_id=conv, source_abs=str(one), original_name="one.txt"
    )
    rel2, size2 = store_upload(
        sender_username="alice", conversation_id=conv, source_abs=str(two), original_name="two.txt"
    )
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="file",
        metadata=pack_attachments([
            attachment_meta(original_name="one.txt", owner_username="alice", owner_rel=rel1, size_bytes=size1),
            attachment_meta(original_name="two.txt", owner_username="alice", owner_rel=rel2, size_bytes=size2),
        ]),
    )
    stored = chat_db.get_message("bob", msg["id"])
    names = [name for _path, name in selected_attachment_entries(stored, [1, 0])]
    assert names == ["two.txt", "one.txt"]


def test_save_copy_and_410_after_delete_upload(chat_env, tmp_path):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import (
        attachment_meta,
        owner_abs_path,
        save_copy_to_data,
        store_upload,
    )

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    src = tmp_path / "upload.gif"
    src.write_bytes(b"GIF89a")
    rel, size = store_upload(
        sender_username="alice",
        conversation_id=conv,
        source_abs=str(src),
        original_name="clip.gif",
    )
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="gif",
        metadata=attachment_meta(
            original_name="clip.gif",
            owner_username="alice",
            owner_rel=rel,
            size_bytes=size,
        ),
    )
    saved, _ = save_copy_to_data(
        recipient_username="bob",
        source_abs=owner_abs_path("alice", rel),
        original_name="clip.gif",
    )
    chat_db.set_saved_rel("bob", msg["id"], saved)
    bob_copy = tmp_path / "bob" / "data" / saved.replace("/", os.sep)
    assert bob_copy.is_file()
    chat_db.delete_message(actor="alice", conversation_id=conv, message_id=msg["id"])
    assert not os.path.isfile(owner_abs_path("alice", rel))
    assert bob_copy.is_file()


def test_edit_reply_react_pin_mute_search(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="text",
        body="hello world",
    )
    edited = chat_db.edit_message(
        actor="alice", conversation_id=conv, message_id=msg["id"], body="hello there"
    )
    assert edited["body"] == "hello there"
    assert edited["edited_at"]
    assert chat_db.get_message("bob", msg["id"])["body"] == "hello there"

    reply = chat_db.insert_message(
        chat_env,
        username="bob",
        conversation_id=conv,
        msg_type="text",
        body="replied",
        reply_to_id=msg["id"],
    )
    assert reply["reply_to_id"] == msg["id"]

    reactions = chat_db.toggle_reaction(
        actor="bob", conversation_id=conv, message_id=msg["id"], emoji="👍"
    )
    assert any(r["username"] == "bob" and r["emoji"] == "👍" for r in reactions)
    assert any(r["username"] == "bob" for r in chat_db.get_message("alice", msg["id"])["reactions"])

    pins = chat_db.pin_message(actor="alice", conversation_id=conv, message_id=msg["id"])
    assert len(pins) == 1
    chat_db.set_muted("bob", conv, True)
    assert chat_db.is_muted("bob", conv)
    assert not chat_db.is_muted("alice", conv)

    hits = chat_db.search_messages("alice", "hello")
    assert any(h["id"] == msg["id"] for h in hits)


def test_pin_cap(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    ids = []
    for i in range(MAX_PINS + 1):
        msg = chat_db.insert_message(
            chat_env, username="alice", conversation_id=conv, msg_type="text", body=f"m{i}"
        )
        ids.append(msg["id"])
    for mid in ids[:MAX_PINS]:
        chat_db.pin_message(actor="alice", conversation_id=conv, message_id=mid)
    with pytest.raises(ValueError, match="pinned"):
        chat_db.pin_message(actor="alice", conversation_id=conv, message_id=ids[-1])


def test_forward_same_pointer(chat_env, tmp_path):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import attachment_meta, store_upload

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    c = chat_db.resolve_user_id(chat_env, "carol")
    dm_ab = chat_db.create_dm_conversation(chat_env, a, b)
    dm_ac = chat_db.create_dm_conversation(chat_env, a, c)
    src = tmp_path / "doc.txt"
    src.write_text("x")
    rel, size = store_upload(
        sender_username="alice",
        conversation_id=dm_ab,
        source_abs=str(src),
        original_name="doc.txt",
    )
    original = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=dm_ab,
        msg_type="file",
        metadata=attachment_meta(
            original_name="doc.txt",
            owner_username="alice",
            owner_rel=rel,
            size_bytes=size,
        ),
    )
    meta = dict(original["metadata"])
    meta["forwarded_from"] = {"username": "alice", "source_message_id": original["id"]}
    fwd = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=dm_ac,
        msg_type="file",
        metadata=meta,
    )
    assert fwd["metadata"]["owner_rel"] == rel
    assert fwd["id"] != original["id"]
    carol_copy = list((tmp_path / "carol").rglob("doc.txt")) if (tmp_path / "carol").exists() else []
    assert carol_copy == []


def test_mentions_extracted(chat_env):
    from aird.plugins.chat import db as chat_db

    _connect(chat_env, "alice", "bob")
    conv = chat_db.create_group_conversation(
        chat_env, creator_username="alice", title="G", member_usernames=["bob"]
    )
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="text",
        body="hey @bob please look",
    )
    assert "bob" in msg["mentions"]


def test_chat_ws_check_origin():
    from aird.plugins.chat.ws import ChatWebSocketHandler

    handler = ChatWebSocketHandler(MagicMock(), MagicMock())
    with patch("aird.plugins.chat.ws.is_valid_websocket_origin", return_value=True) as mock_check:
        assert handler.check_origin("http://localhost:8080") is True
        mock_check.assert_called_once_with(handler, "http://localhost:8080")


def test_copy_to_recipient_share(tmp_path):
    sender_root = tmp_path / "bob"
    recipient_root = tmp_path / "alice"
    sender_root.mkdir()
    recipient_root.mkdir()
    src = sender_root / "report.pdf"
    src.write_bytes(b"pdf-data")
    rel, size = copy_to_recipient_share(
        recipient_root=str(recipient_root),
        sender_username="bob",
        source_abs=str(src),
    )
    assert rel.startswith(".aird-chats/bob/")
    assert size == len(b"pdf-data")
    dest = recipient_root / rel.replace("/", os.sep)
    assert dest.is_file()


def test_copy_chat_file_to_both(tmp_path):
    sender_home = tmp_path / "alice"
    recipient_home = tmp_path / "bob"
    sender_home.mkdir()
    recipient_home.mkdir()
    src = sender_home / "pic.gif"
    src.write_bytes(b"gif")
    sender_rel, recipient_rel, size = copy_chat_file_to_both(
        sender_home=str(sender_home),
        recipient_home=str(recipient_home),
        sender_username="alice",
        recipient_username="bob",
        source_abs=str(src),
        original_name="pic.gif",
    )
    assert sender_rel.startswith(".aird-chats/bob/")
    assert recipient_rel.startswith(".aird-chats/alice/")
    assert size == 3
    assert (sender_home / sender_rel.replace("/", os.sep)).is_file()
    assert (recipient_home / recipient_rel.replace("/", os.sep)).is_file()


def test_chat_share_rel_path():
    rel = chat_share_rel_path("alice", "file.txt")
    assert rel == ".aird-chats/alice/file.txt"


def test_is_chat_enabled_requires_both():
    with patch("aird.plugins.chat.chat_library_available", return_value=True):
        with patch("aird.utils.util.is_feature_enabled", return_value=False):
            assert is_chat_enabled() is False
        with patch("aird.utils.util.is_feature_enabled", return_value=True):
            assert is_chat_enabled() is True
    with patch("aird.plugins.chat.chat_library_available", return_value=False):
        with patch("aird.utils.util.is_feature_enabled", return_value=True):
            assert is_chat_enabled() is False


def test_delete_message_for_everyone(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="x"
    )
    assert chat_db.delete_message(actor="bob", conversation_id=conv, message_id=msg["id"]) is not None
    assert chat_db.get_message("alice", msg["id"]) is None
    assert chat_db.get_message("bob", msg["id"]) is None


def test_get_files_hides_aird_shares(tmp_path):
    from aird.utils.util import get_files_in_directory

    (tmp_path / ".aird-shares").mkdir()
    (tmp_path / ".aird-chats").mkdir()
    (tmp_path / "visible.txt").write_text("x")
    names = [f["name"] for f in get_files_in_directory(str(tmp_path))]
    assert ".aird-shares" not in names
    assert ".aird-chats" not in names
    assert "visible.txt" in names


def test_legacy_migrate(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.migrate import migrate_user_mailbox

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    chat_env.execute(
        "INSERT INTO chat_conversations (created_at, updated_at) VALUES ('t','t')"
    )
    old_cid = chat_env.execute("SELECT last_insert_rowid()").fetchone()[0]
    chat_env.execute(
        "INSERT INTO chat_members (conversation_id, user_id) VALUES (?, ?), (?, ?)",
        (old_cid, a, old_cid, b),
    )
    chat_env.execute(
        """
        INSERT INTO chat_messages
            (conversation_id, sender_id, msg_type, body, metadata_json, attachment_path, created_at)
        VALUES (?, ?, 'text', 'legacy-hi', '{}', NULL, 't')
        """,
        (old_cid, a),
    )
    chat_env.commit()
    reset_pool()
    migrate_user_mailbox(chat_env, "alice")
    convos = chat_db.list_conversations(chat_env, "alice")
    assert any("legacy-hi" in (c.get("last_preview") or "") for c in convos)


def _b64(fill: bytes, n: int = 32) -> str:
    import base64

    return base64.urlsafe_b64encode(fill * n).decode("ascii").rstrip("=")


def test_e2e_stores_ciphertext_not_plaintext(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.e2e import ENCRYPTED_PREVIEW

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    payload = {"v": 1, "iv": _b64(b"\x01", 12), "ct": _b64(b"\xab", 40)}
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="text",
        body="<p>secret-plaintext</p>",
        metadata={"e2e": payload, "mentions": ["bob"]},
    )
    assert msg["body"] == ""
    assert msg["e2e"] is True
    assert msg["metadata"]["e2e"]["ct"] == payload["ct"]
    assert chat_db.get_message("bob", msg["id"])["body"] == ""
    convos = chat_db.list_conversations(chat_env, "bob")
    assert convos[0]["last_preview"] == ENCRYPTED_PREVIEW
    assert chat_db.search_messages("alice", "secret-plaintext") == []
    hits = chat_db.search_messages("alice", payload["ct"][:12])
    assert all(h["id"] != msg["id"] for h in hits)


def test_e2e_identity_rejects_private_jwk(chat_env):
    from aird.plugins.chat.e2e import get_identity_keys, put_identity_key

    pub = {"kty": "EC", "crv": "P-256", "x": _b64(b"\x11"), "y": _b64(b"\x22")}
    put_identity_key(chat_env, "alice", pub)
    assert get_identity_keys(chat_env, ["alice"])["alice"]["x"] == pub["x"]
    with pytest.raises(ValueError, match="Private"):
        put_identity_key(chat_env, "alice", {**pub, "d": _b64(b"\x33")})


def test_e2e_wraps_fanout(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    pub = {"kty": "EC", "crv": "P-256", "x": _b64(b"\x11"), "y": _b64(b"\x22")}
    wrap = {
        "v": 1,
        "kid": _b64(b"k", 16),
        "epk": pub,
        "iv": _b64(b"\x03", 12),
        "ct": _b64(b"\x04", 32),
    }
    stored = chat_db.put_e2e_wraps(
        actor="alice", conversation_id=conv, wraps={"alice": wrap, "bob": wrap}
    )
    assert set(stored) == {"alice", "bob"}
    assert "bob" in chat_db.get_e2e_wraps("bob", conv)


def test_plaintext_messages_still_work(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="<p>visible</p>"
    )
    assert "visible" in msg["body"]
    assert msg["e2e"] is False
    assert any("visible" in (h.get("snippet") or h.get("body") or "") for h in chat_db.search_messages("bob", "visible"))


def test_identity_backup_in_user_space(chat_env):
    from aird.plugins.chat.e2e import load_identity_backup, save_identity_backup

    pub = {"kty": "EC", "crv": "P-256", "x": _b64(b"\x11"), "y": _b64(b"\x22")}
    bundle = {
        "v": 1,
        "kind": "aird-chat-e2e-identity",
        "username": "alice",
        "exported_at": "2026-01-01T00:00:00Z",
        "publicJwk": pub,
        "privateJwk": {**pub, "d": _b64(b"\x33")},
        "kid": _b64(b"k", 16),
    }
    saved = save_identity_backup("alice", bundle)
    loaded = load_identity_backup("alice")
    assert loaded["kid"] == saved["kid"]
    assert loaded["privateJwk"]["d"] == bundle["privateJwk"]["d"]
    assert "d" not in loaded["publicJwk"]
    assert loaded["publicJwk"]["x"] == pub["x"]
    assert load_identity_backup("bob") is None
    with pytest.raises(ValueError, match="another user"):
        save_identity_backup("alice", {**bundle, "username": "bob"})


def test_identity_backup_is_not_replaced_by_another_device(chat_env):
    from aird.plugins.chat.e2e import (
        apply_identity_backup,
        load_identity_backup,
        public_identity_backup,
        save_identity_backup,
    )

    pub = {"kty": "EC", "crv": "P-256", "x": _b64(b"\x11"), "y": _b64(b"\x22")}
    other = {"kty": "EC", "crv": "P-256", "x": _b64(b"\x44"), "y": _b64(b"\x55")}
    bundle = {
        "v": 1,
        "kind": "aird-chat-e2e-identity",
        "username": "alice",
        "publicJwk": pub,
        "privateJwk": {**pub, "d": _b64(b"\x33")},
        "kid": _b64(b"k", 16),
    }
    save_identity_backup("alice", bundle)
    kept = apply_identity_backup("alice", {**bundle, "publicJwk": other, "kid": _b64(b"z", 16)})
    assert kept["kid"] == bundle["kid"]
    assert load_identity_backup("alice")["privateJwk"]["d"] == bundle["privateJwk"]["d"]
    assert "privateJwk" not in public_identity_backup(kept)


def test_conv_key_shared_with_peer(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.e2e import load_conv_key, share_conv_key

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    share_conv_key(
        ["alice", "bob"],
        conv,
        {"v": 1, "conversation_id": conv, "key": _b64(b"\xab", 32)},
    )
    alice_key = load_conv_key("alice", conv)
    bob_key = load_conv_key("bob", conv)
    assert alice_key["key"] == bob_key["key"]
    assert alice_key["conversation_id"] == conv


def test_adopt_conv_key_copies_from_peer(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.e2e import adopt_conv_key, load_conv_key, save_conv_key

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    save_conv_key("alice", conv, {"v": 1, "conversation_id": conv, "key": _b64(b"\xcd", 32)})
    assert load_conv_key("bob", conv) is None
    adopted = adopt_conv_key("bob", conv, ["alice", "bob"])
    assert adopted["key"] == load_conv_key("alice", conv)["key"]
    assert load_conv_key("bob", conv)["key"] == adopted["key"]


def _ec_jwk_pair():
    import base64

    from cryptography.hazmat.primitives.asymmetric import ec

    priv = ec.generate_private_key(ec.SECP256R1())
    nums = priv.private_numbers()
    pubn = nums.public_numbers

    def coord(n):
        return base64.urlsafe_b64encode(n.to_bytes(32, "big")).decode().rstrip("=")

    pub = {"kty": "EC", "crv": "P-256", "x": coord(pubn.x), "y": coord(pubn.y)}
    return pub, {**pub, "d": coord(nums.private_value)}


def _wrap_conv_key(pub_jwk, raw: bytes, conv_id: str) -> dict:
    import os

    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF

    from aird.plugins.chat.e2e import _E2E_INFO, _b64_std, _ec_public_from_jwk

    eph = ec.generate_private_key(ec.SECP256R1())
    shared = eph.exchange(ec.ECDH(), _ec_public_from_jwk(pub_jwk))
    aes_key = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=str(conv_id).encode("utf-8"),
        info=_E2E_INFO,
    ).derive(shared)
    iv = os.urandom(12)
    ct = AESGCM(aes_key).encrypt(iv, raw, None)
    nums = eph.public_key().public_numbers()

    def coord(n):
        import base64

        return base64.urlsafe_b64encode(n.to_bytes(32, "big")).decode().rstrip("=")

    return {
        "v": 1,
        "kid": "aaaaaaaa",
        "epk": {"kty": "EC", "crv": "P-256", "x": coord(nums.x), "y": coord(nums.y)},
        "iv": _b64_std(iv),
        "ct": _b64_std(ct),
    }


def test_recover_conv_key_from_identity_wrap(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.e2e import load_conv_key, recover_conv_key, save_identity_backup

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    pub, priv = _ec_jwk_pair()
    save_identity_backup(
        "alice",
        {
            "v": 1,
            "kind": "aird-chat-e2e-identity",
            "username": "alice",
            "publicJwk": pub,
            "privateJwk": priv,
            "kid": _b64(b"k", 16),
        },
    )
    raw = b"\x42" * 32
    wrap = _wrap_conv_key(pub, raw, conv)
    recovered = recover_conv_key(conv, ["alice", "bob"], {"alice": wrap})
    assert recovered is not None
    assert load_conv_key("alice", conv)["key"] == recovered["key"]
    assert load_conv_key("bob", conv)["key"] == recovered["key"]


def test_concurrent_share_conv_key_same_file(chat_env):
    from concurrent.futures import ThreadPoolExecutor

    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.e2e import load_conv_key, share_conv_key

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    bundle = {"v": 1, "conversation_id": conv, "key": _b64(b"\xee", 32)}

    def write():
        return share_conv_key(["alice", "bob"], conv, bundle)

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda _: write(), range(24)))
    assert all(r["key"] == bundle["key"] for r in results)
    assert load_conv_key("alice", conv)["key"] == bundle["key"]
    assert load_conv_key("bob", conv)["key"] == bundle["key"]


def test_bind_conv_key_keeps_first_key(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.e2e import bind_conv_key, load_conv_key, share_conv_key

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    first = {"v": 1, "conversation_id": conv, "key": _b64(b"\x11", 32)}
    second = {"v": 1, "conversation_id": conv, "key": _b64(b"\x22", 32)}
    share_conv_key(["alice"], conv, first)
    kept = bind_conv_key(["alice", "bob"], conv, second)
    assert kept["key"] == first["key"]
    assert load_conv_key("alice", conv)["key"] == first["key"]
    assert load_conv_key("bob", conv)["key"] == first["key"]


def test_delivery_receipt_recorded_on_sender_mailbox(chat_env):
    from aird.plugins.chat import db as chat_db

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, alice, bob)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="text",
        body="hello",
    )
    receipt = next(r for r in chat_db.list_receipts("alice", conv) if r["username"] == "bob")
    assert receipt["last_delivered_id"] == msg["id"]
    assert receipt["last_delivered_at"]


def test_encrypted_read_receipt_requires_decryption_confirmation(chat_env):
    from aird.plugins.chat import db as chat_db

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, alice, bob)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="text",
        body="",
        metadata={
            "e2e": {
                "v": 1,
                "iv": _b64(b"i", 12),
                "ct": _b64(b"ciphertext", 2),
            }
        },
    )

    chat_db.mark_read(
        actor="bob",
        conversation_id=conv,
        message_id=msg["id"],
        decrypted=False,
    )
    receipt = chat_db.list_receipts("alice", conv)[0]
    assert receipt["decrypted"] is False

    chat_db.mark_read(
        actor="bob",
        conversation_id=conv,
        message_id=msg["id"],
        decrypted=True,
    )
    receipt = chat_db.list_receipts("alice", conv)[0]
    assert receipt["decrypted"] is True


def test_dm_stays_closed_until_peer_accepts(chat_env):
    from aird.plugins.chat import db as chat_db

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, alice, bob)
    alice_row = next(c for c in chat_db.list_conversations(chat_env, "alice") if c["id"] == conv)
    bob_row = next(c for c in chat_db.list_conversations(chat_env, "bob") if c["id"] == conv)
    assert alice_row["request"] == "outgoing"
    assert bob_row["request"] == "incoming"
    assert chat_db.exchange_open("alice", conv) is False
    assert chat_db.exchange_open("bob", conv) is False
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    assert chat_db.exchange_open("alice", conv) is True
    assert chat_db.exchange_open("bob", conv) is True


def test_group_creator_can_talk_before_invitees_accept(chat_env):
    from aird.plugins.chat import db as chat_db

    _connect(chat_env, "alice", "bob")
    _connect(chat_env, "alice", "carol")
    conv = chat_db.create_group_conversation(
        chat_env, creator_username="alice", title="Team", member_usernames=["bob", "carol"]
    )
    assert chat_db.exchange_open("alice", conv) is True
    assert chat_db.exchange_open("bob", conv) is False
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="decline")
    assert chat_db.user_in_conversation("bob", conv) is False
    assert chat_db.exchange_open("alice", conv) is True


def test_delete_dm_requires_a_new_chat_request(chat_env):
    from aird.plugins.chat import db as chat_db

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, alice, bob)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept", central=chat_env)
    chat_db.delete_conversation("alice", conv, chat_env)
    assert chat_db.get_conversation("alice", conv) is None
    assert chat_db.get_conversation("bob", conv) is None
    again = chat_db.create_dm_conversation(chat_env, alice, bob)
    assert again != conv
    revived = chat_db.get_conversation("bob", again)
    assert revived is not None
    assert revived["request"] == "incoming"
    assert chat_db.get_conversation("alice", again)["request"] == "outgoing"


def test_decline_dm_removes_it(chat_env):
    from aird.plugins.chat import db as chat_db

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, alice, bob)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="decline")
    assert chat_db.get_conversation("alice", conv) is None
    assert chat_db.get_conversation("bob", conv) is None


class _EditCapture:
    def __init__(self):
        self.status = 200
        self.payload = None

    def set_status(self, code):
        self.status = code

    def write(self, data):
        self.payload = data

    def get_status(self):
        return self.status


def _open_dm(chat_env):
    from aird.plugins.chat import db as chat_db

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, alice, bob)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    return conv


def _patch_text(conv, message_id, body="edited text", actor="alice"):
    from aird.plugins.chat.handlers import _patch_conversation_message

    handler = _EditCapture()
    msg, unchanged = _patch_conversation_message(
        handler,
        name=actor,
        conversation_id=conv,
        message_id=message_id,
        body={"body": body},
    )
    return handler, msg, unchanged


def _age_receipt(conversation_id, reader, when):
    from datetime import timezone

    from aird.plugins.chat.mailbox import mailbox

    stamp = when.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    with mailbox("alice") as box:
        box.conn.execute(
            "UPDATE receipts SET last_read_at = ? WHERE conversation_id = ? AND username = ?",
            (stamp, conversation_id, reader),
        )
        box.conn.commit()
    return stamp


def _freeze_edit_clock(monkeypatch, when):
    from datetime import datetime

    class _Clock:
        @staticmethod
        def now(tz=None):
            return when

        fromisoformat = staticmethod(datetime.fromisoformat)

    monkeypatch.setattr("aird.plugins.chat.handlers.datetime", _Clock)


def test_unseen_plain_text_can_be_edited(chat_env):
    from aird.plugins.chat import db as chat_db

    conv = _open_dm(chat_env)
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="hello"
    )
    handler, edited, unchanged = _patch_text(conv, msg["id"], "hello there")
    assert handler.status == 200
    assert unchanged is False
    assert edited["body"] == "hello there"
    assert edited["edited_at"]
    assert chat_db.get_message("bob", msg["id"])["body"] == "hello there"


def test_edit_allowed_within_30_seconds_of_seen(chat_env, monkeypatch):
    from datetime import datetime, timedelta, timezone

    from aird.plugins.chat import db as chat_db

    conv = _open_dm(chat_env)
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="hello"
    )
    chat_db.mark_read(actor="bob", conversation_id=conv, message_id=msg["id"])
    seen = datetime(2026, 1, 1, tzinfo=timezone.utc)
    _age_receipt(conv, "bob", seen)
    _freeze_edit_clock(monkeypatch, seen + timedelta(seconds=29))
    handler, edited, _unchanged = _patch_text(conv, msg["id"], "still open")
    assert handler.status == 200
    assert edited["body"] == "still open"


def test_edit_rejected_30_seconds_after_seen(chat_env, monkeypatch):
    from datetime import datetime, timedelta, timezone

    from aird.plugins.chat import db as chat_db

    conv = _open_dm(chat_env)
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="hello"
    )
    chat_db.mark_read(actor="bob", conversation_id=conv, message_id=msg["id"])
    seen = datetime(2026, 1, 1, tzinfo=timezone.utc)
    _age_receipt(conv, "bob", seen)
    _freeze_edit_clock(monkeypatch, seen + timedelta(seconds=30))
    handler, edited, _unchanged = _patch_text(conv, msg["id"], "too late")
    assert edited is None
    assert handler.status == 403
    assert handler.payload == {"error": "Edit window has closed"}
    assert chat_db.get_message("alice", msg["id"])["body"] == "hello"
    assert chat_db.get_message("bob", msg["id"])["edited_at"] in (None, "")


def test_edit_window_uses_earliest_covering_receipt(chat_env, monkeypatch):
    from datetime import datetime, timedelta, timezone

    from aird.plugins.chat import db as chat_db

    _connect(chat_env, "alice", "bob")
    _connect(chat_env, "alice", "carol")
    conv = chat_db.create_group_conversation(
        chat_env, creator_username="alice", title="Team", member_usernames=["bob", "carol"]
    )
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    chat_db.respond_to_request(actor="carol", conversation_id=conv, action="accept")
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="hello"
    )
    chat_db.mark_read(actor="bob", conversation_id=conv, message_id=msg["id"])
    chat_db.mark_read(actor="carol", conversation_id=conv, message_id=msg["id"])
    seen = datetime(2026, 1, 1, tzinfo=timezone.utc)
    _age_receipt(conv, "bob", seen + timedelta(seconds=20))
    _age_receipt(conv, "carol", seen)
    _freeze_edit_clock(monkeypatch, seen + timedelta(seconds=40))
    handler, edited, _unchanged = _patch_text(conv, msg["id"], "too late")
    assert edited is None
    assert handler.status == 403
    assert chat_db.get_message("alice", msg["id"])["body"] == "hello"


def test_later_message_not_covered_by_older_receipt_stays_editable(chat_env, monkeypatch):
    from datetime import datetime, timedelta, timezone

    from aird.plugins.chat import db as chat_db

    conv = _open_dm(chat_env)
    first = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="one"
    )
    chat_db.mark_read(actor="bob", conversation_id=conv, message_id=first["id"])
    seen = datetime(2020, 1, 1, tzinfo=timezone.utc)
    _age_receipt(conv, "bob", seen)
    second = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="two"
    )
    _freeze_edit_clock(monkeypatch, seen + timedelta(seconds=60))
    handler, edited, _unchanged = _patch_text(conv, second["id"], "two edited")
    assert handler.status == 200
    assert edited["body"] == "two edited"
    late, rejected, _unchanged = _patch_text(conv, first["id"], "one edited")
    assert rejected is None
    assert late.status == 403
    assert chat_db.get_message("alice", first["id"])["body"] == "one"


def test_e2e_unread_receipt_does_not_start_edit_window(chat_env, monkeypatch):
    from datetime import datetime, timedelta, timezone

    from aird.plugins.chat import db as chat_db

    conv = _open_dm(chat_env)
    payload = {"v": 1, "iv": _b64(b"\x01", 12), "ct": _b64(b"\xab", 24)}
    msg = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="text",
        body="",
        metadata={"e2e": payload},
    )
    chat_db.mark_read(
        actor="bob", conversation_id=conv, message_id=msg["id"], decrypted=False
    )
    seen = datetime(2020, 1, 1, tzinfo=timezone.utc)
    _age_receipt(conv, "bob", seen)
    _freeze_edit_clock(monkeypatch, seen + timedelta(seconds=120))
    handler, edited, _unchanged = _patch_text(conv, msg["id"], "decoded later")
    assert handler.status == 200
    assert edited["body"] == "decoded later"

    chat_db.mark_read(
        actor="bob", conversation_id=conv, message_id=msg["id"], decrypted=True
    )
    _age_receipt(conv, "bob", seen)
    closed, rejected, _unchanged = _patch_text(conv, msg["id"], "after seen")
    assert rejected is None
    assert closed.status == 403
    assert chat_db.get_message("alice", msg["id"])["body"] == "decoded later"


def test_file_folder_gif_are_not_editable(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import attachment_meta

    conv = _open_dm(chat_env)
    cases = (
        ("file", "notes.txt", None),
        ("gif", "clip.gif", "gif"),
        ("file", "photos", "folder"),
    )
    for msg_type, name, kind in cases:
        msg = chat_db.insert_message(
            chat_env,
            username="alice",
            conversation_id=conv,
            msg_type=msg_type,
            body="caption",
            metadata=attachment_meta(
                original_name=name,
                owner_username="alice",
                owner_rel=f".aird-chats/c/{conv}/{name}",
                size_bytes=3,
                media_kind=kind,
            ),
        )
        handler, edited, _unchanged = _patch_text(conv, msg["id"], "nope")
        assert edited is None
        assert handler.status == 400
        assert handler.payload == {"error": "Message is not editable"}
        assert chat_db.get_message("alice", msg["id"])["body"] == "caption"


def test_other_sender_cannot_edit(chat_env):
    from aird.plugins.chat import db as chat_db

    conv = _open_dm(chat_env)
    msg = chat_db.insert_message(
        chat_env, username="alice", conversation_id=conv, msg_type="text", body="mine"
    )
    handler, edited, _unchanged = _patch_text(conv, msg["id"], "stolen", actor="bob")
    assert edited is None
    assert handler.status == 200
    assert chat_db.get_message("alice", msg["id"])["body"] == "mine"


def test_put_path_drops_stored_conv_key(chat_env):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.e2e import delete_stored_conv_keys, load_conv_key, save_conv_key

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, alice, bob)
    save_conv_key("alice", conv, {"v": 1, "conversation_id": conv, "key": _b64(b"\x11", 32)})
    delete_stored_conv_keys(["alice", "bob"], conv)
    assert load_conv_key("alice", conv) is None


def _forward_env(chat_env, tmp_path):
    from types import SimpleNamespace

    from aird.plugins.chat import db as chat_db

    alice = chat_db.resolve_user_id(chat_env, "alice")
    bob = chat_db.resolve_user_id(chat_env, "bob")
    carol = chat_db.resolve_user_id(chat_env, "carol")
    dm_ab = chat_db.create_dm_conversation(chat_env, alice, bob)
    chat_db.respond_to_request(actor="bob", conversation_id=dm_ab, action="accept")
    dm_ac = chat_db.create_dm_conversation(chat_env, alice, carol)
    pending = chat_db.create_dm_conversation(chat_env, bob, carol)
    return SimpleNamespace(db_conn=chat_env), alice, dm_ab, dm_ac, pending


def test_forward_reports_blocked_target(chat_env, tmp_path):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.handlers import _forward_message_to_targets

    handler, alice, dm_ab, dm_ac, _ = _forward_env(chat_env, tmp_path)
    src = chat_db.insert_message(
        chat_env, username="alice", conversation_id=dm_ab, msg_type="text", body="hello"
    )
    messages, results = _forward_message_to_targets(
        handler,
        name="alice",
        uid=alice,
        conversation_id=dm_ab,
        src=src,
        targets=[dm_ac, "missing-conversation", dm_ac],
    )
    assert messages == []
    assert [r["ok"] for r in results] == [False, False]
    assert results[0]["error"] == "Chat request not accepted yet"
    assert results[1]["error"] == "Conversation not found"


def test_forward_encrypted_file_keeps_pointer_with_new_ciphertext(chat_env, tmp_path):
    from aird.plugins.chat import db as chat_db
    from aird.plugins.chat.files import attachment_meta, store_upload
    from aird.plugins.chat.handlers import _forward_message_to_targets

    handler, alice, dm_ab, dm_ac, _ = _forward_env(chat_env, tmp_path)
    chat_db.respond_to_request(actor="carol", conversation_id=dm_ac, action="accept")
    doc = tmp_path / "clip.mp4"
    doc.write_bytes(b"video")
    rel, size = store_upload(
        sender_username="alice", conversation_id=dm_ab, source_abs=str(doc), original_name="clip.mp4"
    )
    meta = attachment_meta(
        original_name="clip.mp4",
        owner_username="alice",
        owner_rel=rel,
        size_bytes=size,
        saved_rel="saved/clip.mp4",
        share_id="old-share",
        share_url="/s/old-share",
    )
    meta["attachments"] = [dict(meta)]
    meta["e2e"] = {"v": 1, "iv": _b64(b"\x01", 12), "ct": _b64(b"\xab", 24)}
    src = chat_db.insert_message(
        chat_env, username="alice", conversation_id=dm_ab, msg_type="file", body="", metadata=meta
    )
    fresh = {"v": 1, "iv": _b64(b"\x02", 12), "ct": _b64(b"\xcd", 24)}

    _, no_key = _forward_message_to_targets(
        handler, name="alice", uid=alice, conversation_id=dm_ab, src=src, targets=[dm_ac]
    )
    assert no_key[0]["ok"] is False

    messages, results = _forward_message_to_targets(
        handler,
        name="alice",
        uid=alice,
        conversation_id=dm_ab,
        src=src,
        targets=[dm_ac],
        e2e_by_target={dm_ac: fresh},
    )
    assert results == [{"conversation_id": dm_ac, "ok": True, "message_id": messages[0]["id"]}]
    out = messages[0]["metadata"]
    assert out["owner_rel"] == rel
    assert out["e2e"]["ct"] == fresh["ct"]
    assert out["forwarded_from"]["source_message_id"] == src["id"]
    for key in ("saved_rel", "share_id", "share_url"):
        assert key not in out
        assert key not in out["attachments"][0]


def test_klipy_message_preview_and_search(chat_env):
    from aird.plugins.chat import db as chat_db

    a = chat_db.resolve_user_id(chat_env, "alice")
    b = chat_db.resolve_user_id(chat_env, "bob")
    conv = chat_db.create_dm_conversation(chat_env, a, b)
    chat_db.respond_to_request(actor="bob", conversation_id=conv, action="accept")
    rec = {
        "id": "hello-hi-662",
        "title": "cat blink",
        "preview": "https://static2.klipy.com/ii/abc/sm.gif",
        "url": "https://static.klipy.com/ii/abc/md.gif",
        "width": 200,
        "height": 100,
        "page": "https://klipy.com/gifs/hello-hi-662",
    }
    bad = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="gif",
        body="",
        metadata={"klipy": {**rec, "id": "bad-slug", "url": "https://evil.example/a.gif"}},
    )
    good = chat_db.insert_message(
        chat_env,
        username="alice",
        conversation_id=conv,
        msg_type="gif",
        body="",
        metadata={"klipy": rec},
    )
    listed = chat_db.list_conversations(chat_env, "bob")
    assert listed[0]["last_preview"] == "Sent a GIF"
    msgs = {m["id"]: m for m in chat_db.list_messages("bob", conv)}
    assert msgs[good["id"]]["metadata"]["klipy"]["title"] == "cat blink"
    assert "klipy" not in msgs[bad["id"]]["metadata"]
    found = chat_db.search_messages("bob", "blink")
    assert found and "blink" in found[0]["snippet"]


def test_meet_chat_is_created_once(chat_env):
    from aird.plugins.chat import db as chat_db

    first = chat_db.ensure_meet_conversation(
        chat_env, meet_id="meet-1", title="Standup", usernames=["alice"]
    )
    second = chat_db.ensure_meet_conversation(
        chat_env, meet_id="meet-1", title="Standup", usernames=["alice", "bob"]
    )
    assert first == second == chat_db.meet_conversation_id("meet-1")
    conv = chat_db.get_conversation("bob", first)
    assert conv["kind"] == "group"
    assert {m["username"] for m in conv["members"]} == {"alice", "bob"}
    assert chat_db.delete_meet_conversation(chat_env, "alice", "meet-1") is True
    assert chat_db.get_conversation("alice", first) is None
    assert chat_db.get_conversation("bob", first) is None
    assert chat_db.delete_meet_conversation(chat_env, "alice", "meet-1") is False


def test_a_big_file_uploaded_into_the_chat_folder_attaches_like_a_direct_upload(chat_env, tmp_path):
    from aird.plugins.chat.files import owner_abs_path, resolve_media_kind
    from aird.plugins.chat.handlers import _chat_attachment_already_stored

    rel = ".aird-chats/c/conv1/abc/film.mp4"
    path = owner_abs_path("alice", rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as out:
        out.write(b"x" * 10)
    att, err = _chat_attachment_already_stored(name="alice", source_path=rel, media_kind=None)
    assert err is None
    assert att["owner_rel"] == rel and att["size_bytes"] == 10 and att["media_kind"] == resolve_media_kind("film.mp4")
    assert "share_id" not in att or not att.get("share_id")
    for bad in (".aird-chats/c/conv1/abc/missing.mp4", ".aird-chats/c/conv1/../../data/x"):
        att, err = _chat_attachment_already_stored(name="alice", source_path=bad, media_kind=None)
        assert att is None and err[0] == 400
