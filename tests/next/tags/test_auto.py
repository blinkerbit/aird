"""Automatic tags: what Aird tags by itself, history and state tags, switches, hand removal, the past-items job, HTTP."""

from __future__ import annotations

import io
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from unittest import mock

import pytest

from aird.db import user_tags
from aird.next.tags import auto
from aird.plugins.collab import lists_db
from aird.services.user_tag_access import ACCESS_NONE, file_tag_access
from tests.next.tags.support import open_env
from tests.next.tags.test_api import TagsHttpTest


@pytest.fixture
def env(tmp_path):
    yield from open_env(tmp_path)


def _jpeg(exif: bool = True) -> bytes:
    from PIL import Image

    picture = Image.new("RGB", (32, 24), "orange")
    out = io.BytesIO()
    if exif:
        data = Image.Exif()
        data[0x010F] = "PhoneMaker"
        data[0x0110] = "Phone 9"
        picture.save(out, "JPEG", exif=data.tobytes())
    else:
        picture.save(out, "JPEG")
    return out.getvalue()


def _png() -> bytes:
    from PIL import Image

    out = io.BytesIO()
    Image.new("RGB", (8, 8), "blue").save(out, "PNG")
    return out.getvalue()


def _linked(env, username: str, key: str) -> set[tuple[str, str]]:
    tag_id = auto.system_tag_id(env.db, username, key, create=False)
    if tag_id is None:
        return set()
    return {(str(r[0]), str(r[1])) for r in env.db.execute("SELECT kind, resource_key FROM user_tag_links WHERE tag_id = ?", (tag_id,)).fetchall()}


def _on(env, username: str, key: str, kind: str = "file") -> list[str]:
    return [entry["key"] for entry in auto.matches(env.db, username, key).get(kind, [])]


# --------------------------------------------------------------------------- the rules


def test_rules_have_fixed_keys_and_names():
    assert set(auto.RULES) == {
        "chat-attachment", "email-attachment", "voice-note", "photo", "screenshot", "video", "document", "large", "shared",
        "shared-with-me", "from-chat", "assigned-to-me", "mentions-me", "overdue", "due-this-week", "newsletter", "invite", "booking",
    }  # fmt: skip
    assert auto.RULES["photo"].label_key == "tags.auto.name.photo"
    assert auto.COMPUTED == {"shared", "shared-with-me", "assigned-to-me", "overdue", "due-this-week"}
    assert auto.mail_keyword("newsletter") == "$aird-newsletter"


def test_apply_makes_a_private_system_tag(env):
    origin = {"kind": "chat.conversation", "id": "c1", "title": "Family", "url": "/chat/c1", "junk": {"x": 1}}
    assert auto.apply(env.db, "alice", "chat-attachment", "file", "/Docs/plan.pdf/", origin)
    tag_id = auto.system_tag_id(env.db, "alice", "chat-attachment", create=False)
    row = env.db.execute("SELECT name, access, system_key FROM user_tags WHERE id = ?", (tag_id,)).fetchone()
    assert row["name"] == "✦chat-attachment" and row["access"] == "none" and row["system_key"] == "chat-attachment"
    assert _linked(env, "alice", "chat-attachment") == {("file", "Docs/plan.pdf")}
    [entry] = auto.matches(env.db, "alice", "chat-attachment")["file"]
    assert entry["origin"] == {"kind": "chat.conversation", "id": "c1", "title": "Family", "url": "/chat/c1"}
    # Not in the tag picker, not matched by file tags, and a tag of your own by that name stays yours.
    assert user_tags.list_tags_for_owner(env.db, "alice") == []
    mine = env.tag("chat-attachment")
    assert mine != tag_id and [t["id"] for t in user_tags.list_tags_for_owner(env.db, "alice")] == [mine]
    assert user_tags.create_tag(env.db, owner_username="alice", name="✦photo") is None
    # Wrong kind, unknown key, computed key, no name: nothing.
    assert not auto.apply(env.db, "alice", "chat-attachment", "poll", "p1")
    assert not auto.apply(env.db, "alice", "nope", "file", "x")
    assert not auto.apply(env.db, "alice", "shared", "file", "x")
    assert not auto.apply(env.db, "", "photo", "file", "x")


def test_never_raises(env):
    broken = sqlite3.connect(":memory:")
    broken.close()
    assert auto.apply(broken, "alice", "photo", "file", "a.jpg") is False
    assert auto.remove(broken, "alice", "photo", "file", "a.jpg") is False
    assert auto.moved(broken, "alice", "file", "a", "b") is False
    assert auto.deleted(broken, "alice", "file", "a") is False
    assert auto.copied(broken, "alice", "a", "b") is False
    assert auto.file_changed(broken, "alice", "a.jpg") is False


def test_inside_a_callers_transaction_nothing_is_committed(env):
    env.db.execute("BEGIN")
    auto.apply(env.db, "alice", "booking", "event", "ev1")
    env.db.rollback()
    assert _on(env, "alice", "booking", "event") == []


def test_history_tags_stay_and_state_tags_follow(env):
    auto.apply(env.db, "alice", "chat-attachment", "file", "a.pdf")
    auto.apply(env.db, "alice", "large", "file", "a.pdf")
    auto.apply(env.db, "alice", "mentions-me", "mail", "acc1/m1")
    assert not auto.remove(env.db, "alice", "chat-attachment", "file", "a.pdf")
    assert auto.remove(env.db, "alice", "large", "file", "a.pdf")
    assert auto.remove(env.db, "alice", "mentions-me", "mail", "acc1/m1")
    assert _on(env, "alice", "chat-attachment") == ["a.pdf"]
    assert _on(env, "alice", "large") == [] and _linked(env, "alice", "large") == set()
    assert _on(env, "alice", "mentions-me", "mail") == []


def test_every_stored_rule_can_be_applied(env):
    for key, rule in auto.RULES.items():
        if rule.computed:
            continue
        for kind in rule.kinds:
            assert auto.apply(env.db, "bob", key, kind, f"{kind}-1"), (key, kind)
            assert _on(env, "bob", key, kind) == [f"{kind}-1"]
            if kind in auto.LINKABLE:
                assert (kind, f"{kind}-1") in _linked(env, "bob", key)
    # Lines, mail and events live only in the automatic table (user_tag_links can't hold them).
    assert all(kind in auto.LINKABLE for kind, _key in _linked(env, "bob", "mentions-me"))


def test_taken_off_by_hand_stays_off_until_put_back(env):
    auto.apply(env.db, "alice", "document", "file", "cv.pdf")
    tag_id = auto.system_tag_id(env.db, "alice", "document", create=False)
    # The old tag field removes a link: that's taking it off by hand.
    assert user_tags.remove_link(env.db, tag_id, owner_username="alice", kind="file", resource_key="cv.pdf")
    auto.apply(env.db, "alice", "document", "file", "cv.pdf")
    assert _linked(env, "alice", "document") == set() and _on(env, "alice", "document") == []
    assert auto.removed_on(env.db, "alice", "file", "cv.pdf") == ["document"]
    assert auto.state_tags_for(env.db, "alice", "file", ["cv.pdf"]) == {"cv.pdf": []}
    assert auto.put_back(env.db, "alice", "document", "file", "cv.pdf")
    assert _linked(env, "alice", "document") == {("file", "cv.pdf")}
    assert auto.removed_on(env.db, "alice", "file", "cv.pdf") == []
    # Putting back where the rule doesn't hold does nothing.
    assert not auto.put_back(env.db, "alice", "document", "file", "other.pdf")
    # Adding the link by hand also puts it back.
    auto.remove_by_hand(env.db, "alice", "document", "file", "cv.pdf")
    user_tags.add_link(env.db, tag_id, owner_username="alice", kind="file", resource_key="cv.pdf")
    assert _linked(env, "alice", "document") == {("file", "cv.pdf")}


def test_switching_off_takes_it_off_and_on_puts_back_past_items(env):
    auto.apply(env.db, "alice", "photo", "file", "a.jpg")
    view = auto.set_off(env.db, "alice", "photo", True)
    assert view["on"] is False and view["count"] == 0
    assert _linked(env, "alice", "photo") == set() and not auto.active(env.db, "alice", "photo")
    # While off it keeps noting what it would tag, without showing it.
    auto.apply(env.db, "alice", "photo", "file", "b.jpg")
    assert _linked(env, "alice", "photo") == set() and auto.matches(env.db, "alice", "photo") == {}
    assert auto.state_tags_for(env.db, "alice", "file", ["a.jpg"]) == {"a.jpg": []}
    # Undo / on again: past items too.
    view = auto.set_off(env.db, "alice", "photo", False)
    assert view["on"] is True and view["count"] == 2
    assert _linked(env, "alice", "photo") == {("file", "a.jpg"), ("file", "b.jpg")}
    # Someone else's switch is theirs.
    auto.apply(env.db, "bob", "photo", "file", "c.jpg")
    auto.set_off(env.db, "alice", "photo", True)
    assert _linked(env, "bob", "photo") == {("file", "c.jpg")}


def test_admin_switch_is_for_everyone(env):
    auto.apply(env.db, "alice", "video", "file", "a.mp4")
    auto.apply(env.db, "bob", "video", "file", "b.mp4")
    assert auto.set_admin_off(env.db, ["video"]) == {"video"}
    assert _linked(env, "alice", "video") == set() and _linked(env, "bob", "video") == set()
    assert not auto.apply(env.db, "alice", "video", "file", "c.mp4")
    assert not auto.active(env.db, "bob", "video")
    assert auto.rule_view(env.db, "alice", "video")["adminOff"] is True
    auto.set_off(env.db, "bob", "video", True)
    auto.set_admin_off(env.db, [])
    assert _linked(env, "alice", "video") == {("file", "a.mp4")}
    assert _linked(env, "bob", "video") == set()  # Bob's own switch is still off
    with pytest.raises(KeyError):
        auto.set_admin_off(env.db, ["nope"])


def test_system_tags_never_give_access(env):
    auto.apply(env.db, "alice", "document", "file", "cv.pdf")
    tag_id = auto.system_tag_id(env.db, "alice", "document", create=False)
    assert user_tags.update_tag(env.db, tag_id, owner_username="alice", members=["bob"]) is None
    assert user_tags.update_tag(env.db, tag_id, owner_username="alice", name="Docs") is None
    assert user_tags.update_tag(env.db, tag_id, owner_username="alice", color="#f43f5e") is not None
    assert not user_tags.delete_tag(env.db, tag_id, owner_username="alice")
    assert file_tag_access(env.db, viewer="bob", owner_username="alice", rel_path="cv.pdf") == ACCESS_NONE
    assert user_tags.list_granted_files(env.db, "bob") == []


# --------------------------------------------------------------------------- files


def test_what_a_file_is(env):
    cases = {
        "Camera/IMG_1.jpg": (_jpeg(True), {"photo"}),
        "Saved/plain.jpg": (_jpeg(False), set()),
        "Pictures/shot.png": (_png(), {"screenshot"}),
        "Pictures/Screenshot 2026-12-01.jpg": (_jpeg(False), {"screenshot"}),
        "Movies/trip.mov": (b"x", {"video"}),
        "Docs/cv.pdf": (b"x", {"document"}),
        "Voice/voice_1700000000.m4a": (b"x", {"voice-note"}),
        "Other/file.bin": (b"x", set()),
    }
    for rel, (data, expected) in cases.items():
        path = env.write("alice", rel, data)
        assert auto.file_kinds(rel, path) == expected, rel
        assert auto.file_changed(env.db, "alice", rel)
    assert _on(env, "alice", "photo") == ["Camera/IMG_1.jpg"]
    assert set(_on(env, "alice", "screenshot")) == {"Pictures/shot.png", "Pictures/Screenshot 2026-12-01.jpg"}
    assert _on(env, "alice", "voice-note") == ["Voice/voice_1700000000.m4a"]
    with mock.patch.object(auto, "LARGE_BYTES", 10):
        env.write("alice", "Docs/cv.pdf", b"y" * 20)
        auto.file_changed(env.db, "alice", "Docs/cv.pdf")
        assert _on(env, "alice", "large") == ["Docs/cv.pdf"]
        # Rewritten smaller: large is a state tag and comes off.
        env.write("alice", "Docs/cv.pdf", b"y")
        auto.file_changed(env.db, "alice", "Docs/cv.pdf")
        assert _on(env, "alice", "large") == []
    assert auto.file_kinds("big.zip", size=auto.LARGE_BYTES + 1) == {"large"}
    assert not auto.file_changed(env.db, "alice", "missing.pdf")


def test_moving_and_deleting_carry_every_tag(env):
    mine = env.tag("Work")
    env.link(mine, "file", "Old/a.pdf")
    auto.apply(env.db, "alice", "document", "file", "Old/a.pdf")
    auto.apply(env.db, "alice", "chat-attachment", "file", "Old/sub/b.pdf", {"kind": "chat.conversation", "id": "c1"})
    auto.apply(env.db, "alice", "photo", "file", "Older/c.jpg")
    auto.remove_by_hand(env.db, "alice", "document", "file", "Old/a.pdf")
    assert auto.moved(env.db, "alice", "file", "Old", "New")
    assert _on(env, "alice", "chat-attachment") == ["New/sub/b.pdf"]
    assert _on(env, "alice", "photo") == ["Older/c.jpg"]  # a different folder that starts the same
    assert auto.matches(env.db, "alice", "chat-attachment")["file"][0]["origin"]["id"] == "c1"
    assert auto.removed_on(env.db, "alice", "file", "New/a.pdf") == ["document"]
    assert [r[0] for r in env.db.execute("SELECT resource_key FROM user_tag_links WHERE tag_id = ?", (mine,))] == ["New/a.pdf"]
    # Someone else's tags on a same-named path don't move.
    other = env.tag("Bob's", "bob")
    env.link(other, "file", "Older/c.jpg")
    assert auto.deleted(env.db, "alice", "file", "Older")
    assert _on(env, "alice", "photo") == []
    assert [r[0] for r in env.db.execute("SELECT resource_key FROM user_tag_links WHERE tag_id = ?", (other,))] == ["Older/c.jpg"]
    assert auto.deleted(env.db, "alice", "file", "New")
    assert _on(env, "alice", "chat-attachment") == [] and auto.removed_on(env.db, "alice", "file", "New/a.pdf") == []


def test_a_copy_keeps_what_it_is_not_where_it_came_from(env):
    auto.apply(env.db, "alice", "photo", "file", "A/p.jpg")
    auto.apply(env.db, "alice", "chat-attachment", "file", "A/p.jpg")
    assert auto.copied(env.db, "alice", "A", "B")
    assert set(_on(env, "alice", "photo")) == {"A/p.jpg", "B/p.jpg"}
    assert _on(env, "alice", "chat-attachment") == ["A/p.jpg"]


# --------------------------------------------------------------------------- state tags worked out when read


def _share(env, sid: str, owner: str, paths: list[str], people: list[str] | None = None, share_type: str = "static") -> None:
    from aird.db.shares import insert_share

    insert_share(env.db, sid, "2026-12-01", paths, allowed_users=people, share_type=share_type, created_by=owner)


def test_shared_and_shared_with_me(env):
    _share(env, "s1", "alice", ["Trip/plan.pdf"], ["bob"])
    tag_id = env.tag("Family", "alice", ("carol",))
    env.link(tag_id, "file", "Photos")
    made = lists_db.create_list(env.db, organizer="alice", title="Groceries", kind="todo", visibility="private", items=[], participants=["bob"])
    solo = lists_db.create_list(env.db, organizer="alice", title="Mine", kind="todo", visibility="private", items=[])
    assert set(_on(env, "alice", "shared")) == {"Trip/plan.pdf", "Photos"}
    assert _on(env, "alice", "shared", "list") == [str(made["id"])]
    assert _on(env, "bob", "shared-with-me") == ["@alice/Trip/plan.pdf"]
    assert _on(env, "carol", "shared-with-me") == ["@alice/Photos"]
    assert _on(env, "bob", "shared-with-me", "list") == [str(made["id"])]
    assert _on(env, "alice", "shared-with-me", "list") == []
    assert auto.state_tags_for(env.db, "alice", "list", [str(made["id"]), str(solo["id"])]) == {str(made["id"]): ["shared"], str(solo["id"]): []}
    # State tags follow: the share ends, the tag comes off.
    env.db.execute("DELETE FROM shares WHERE id = 's1'")
    env.db.commit()
    assert _on(env, "bob", "shared-with-me") == []
    # And never give access: there's nothing to share them with.
    assert auto.count(env.db, "alice", "shared") == 2


def _line(env, list_id: str, text: str, due: datetime | None, *, done: bool = False, member: str | None = None) -> str:
    import uuid

    item_id = uuid.uuid4().hex
    now = "2026-12-01T00:00:00+00:00"
    env.db.execute(
        "INSERT INTO list_items (id, list_id, text, done, due_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
        (item_id, list_id, text, 1 if done else 0, due.isoformat() if due else None, now, now),
    )
    if member:
        env.db.execute("INSERT INTO list_item_members (item_id, list_id, username) VALUES (?,?,?)", (item_id, list_id, member))
    env.db.commit()
    return item_id


def test_lines_assigned_overdue_and_due_this_week(env):
    made = lists_db.create_list(env.db, organizer="alice", title="Jobs", kind="todo", visibility="private", items=[])
    list_id = str(made["id"])
    now = datetime.now(timezone.utc)
    late = _line(env, list_id, "Late", now - timedelta(days=1), member="bob")
    soon = _line(env, list_id, "Soon", now + timedelta(days=2))
    later = _line(env, list_id, "Later", now + timedelta(days=30), member="bob")
    done = _line(env, list_id, "Done", now - timedelta(days=3), done=True, member="bob")
    assert _on(env, "alice", "overdue", "line") == [late]
    assert _on(env, "alice", "due-this-week", "line") == [soon]
    assert set(_on(env, "bob", "assigned-to-me", "line")) == {late, later}
    assert _on(env, "bob", "overdue", "line") == [late]
    assert done not in _on(env, "bob", "assigned-to-me", "line")
    assert auto.state_tags_for(env.db, "bob", "line", [late, soon]) == {late: ["assigned-to-me", "overdue"], soon: []}
    # Taken off by hand, a worked-out tag stays off that line too.
    auto.remove_by_hand(env.db, "bob", "overdue", "line", late)
    assert auto.state_tags_for(env.db, "bob", "line", [late]) == {late: ["assigned-to-me"]}
    assert _on(env, "bob", "overdue", "line") == []
    assert auto.put_back(env.db, "bob", "overdue", "line", late)
    # Switched off: gone from items and Tags.
    auto.set_off(env.db, "bob", "assigned-to-me", True)
    assert auto.state_tags_for(env.db, "bob", "line", [late]) == {late: ["overdue"]}


def test_hide_setting(env):
    from aird.next.core.settings import put_setting

    assert auto.hidden(env.db, "alice") is False
    put_setting(env.db, "alice", auto.HIDE_SETTING, True, 0)
    assert auto.hidden(env.db, "alice") is True and auto.overview(env.db, "alice")["hidden"] is True


def test_overview_counts(env):
    auto.apply(env.db, "alice", "photo", "file", "a.jpg")
    auto.apply(env.db, "alice", "photo", "file", "b.jpg")
    auto.remove_by_hand(env.db, "alice", "photo", "file", "b.jpg")
    rules = {rule["key"]: rule for rule in auto.overview(env.db, "alice")["rules"]}
    assert list(rules) == list(auto.RULES)
    assert rules["photo"]["count"] == 1 and rules["photo"]["on"] and rules["photo"]["color"] == "neutral"
    assert rules["chat-attachment"]["history"] is True and rules["overdue"]["computed"] is True


# --------------------------------------------------------------------------- the past-items job


def test_backfill_in_batches(env):
    from aird.next.mail.files import DEFAULT_FOLDER

    conv = "conv-1"
    sent = env.message(
        "alice",
        conv,
        sender="alice",
        created="2026-01-01T00:00:01+00:00",
        meta={"attachments": [{"owner_username": "alice", "owner_rel": "Docs/cv.pdf", "original_name": "cv.pdf"}]},
    )
    env.message(
        "alice",
        conv,
        sender="alice",
        created="2026-01-01T00:00:02+00:00",
        meta={"owner_username": "alice", "owner_rel": ".aird-chats/c/conv-1/voice_1.m4a", "original_name": "voice_1.m4a"},
    )
    env.message(
        "bob",
        conv,
        sender="alice",
        created="2026-01-01T00:00:01+00:00",
        meta={"owner_username": "alice", "owner_rel": "Docs/cv.pdf", "original_name": "cv.pdf", "saved_rel": "Downloads/cv.pdf"},
    )
    env.write("alice", f"{DEFAULT_FOLDER}/invoice.pdf")
    env.write("alice", "Camera/IMG_1.jpg", _jpeg(True))
    env.write("alice", ".hidden/secret.pdf")
    for n in range(5):
        env.write("bob", f"Docs/{n}.pdf")
    runs = 0
    while auto.backfill(env.db, budget=2) and runs < 40:
        runs += 1
    assert 5 < runs < 40
    [entry] = auto.matches(env.db, "alice", "chat-attachment")["file"]
    assert entry["key"] == "Docs/cv.pdf"
    assert entry["origin"] == {"kind": "chat.conversation", "id": conv, "title": "Family", "messageId": sent, "url": f"/chat?c={conv}&m={sent}"}
    # A recording only kept in the chat store isn't in Files: not tagged.
    assert _on(env, "alice", "voice-note") == []
    assert _on(env, "bob", "chat-attachment") == ["Downloads/cv.pdf"]
    assert _on(env, "alice", "email-attachment") == [f"{DEFAULT_FOLDER}/invoice.pdf"]
    assert _on(env, "alice", "photo") == ["Camera/IMG_1.jpg"]
    # The file-type walk tags what is in Files now (cv.pdf was sent from Files but isn't there in this test).
    assert _on(env, "alice", "document") == [f"{DEFAULT_FOLDER}/invoice.pdf"]
    assert len(_on(env, "bob", "document")) == 5
    assert ".hidden/secret.pdf" not in _on(env, "alice", "document")
    # Done: later runs do nothing.
    assert auto.backfill(env.db, budget=50) == 0
    stages = {(r[0], r[1]): r[2] for r in env.db.execute("SELECT username, stage, done FROM user_tag_auto_jobs")}
    assert stages[("alice", "files")] == 1 and stages[("bob", "chat")] == 1


def test_backfill_skips_what_the_admin_turned_off(env):
    env.write("alice", "Docs/a.pdf")
    auto.set_admin_off(env.db, list(auto.TYPE_KEYS))
    while auto.backfill(env.db, budget=50):
        pass
    assert _on(env, "alice", "document") == []


def test_jobs_and_schema_hooks():
    from aird.next import tags

    jobs = {job.name: job for job in tags.jobs()}
    assert jobs["tags.auto.backfill"].flag == "auto_tags" and jobs["tags.auto.backfill"].interval_s == 60.0
    assert jobs["tags.groups.sweep"].flag == "references"
    conn = sqlite3.connect(":memory:")
    tags.ensure_schema(conn)  # no user tags yet: nothing to do, no error
    conn.execute("CREATE TABLE user_tags (id INTEGER PRIMARY KEY, owner_username TEXT, name TEXT, access TEXT, color TEXT, created_at TEXT)")
    tags.ensure_schema(conn)
    assert {"user_tag_auto", "user_tag_groups", "collab_people_groups"} <= {r[0] for r in conn.execute("SELECT name FROM sqlite_master")}


# --------------------------------------------------------------------------- HTTP


class AutoHttpTest(TagsHttpTest):
    def setUp(self):
        super().setUp()
        from aird.next.core.settings import ensure_schema

        ensure_schema(self.db)
        self.db.execute("UPDATE users SET role = 'admin' WHERE username = 'cleo'")
        self.db.commit()

    def admin(self, path, method="GET", body=None, **kwargs):
        return self.call(path, method, body, user="cleo", **kwargs)

    def get_app(self):
        from aird.next.tags import routes

        class _Auth:
            def get_current_user(self):
                name = self.request.headers.get("X-Test-User")
                role = "admin" if name == "cleo" else "user"
                return {"username": name, "role": role, "must_change_password": False} if name else None

            def is_admin_user(self):
                return self.request.headers.get("X-Test-User") == "cleo"

        import tornado.web

        table = [(pattern, type(handler.__name__, (_Auth, handler), {})) for pattern, handler in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def test_settings_switch_and_undo(self):
        auto.apply(self.db, "ana", "document", "file", "notes.txt")
        page = self.call("/api/next/tags/auto", expect=200)
        doc = next(rule for rule in page["rules"] if rule["key"] == "document")
        assert doc["count"] == 1 and doc["on"] is True and page["hidden"] is False
        off = self.call("/api/next/tags/auto/document", "PUT", {"on": False}, expect=200)
        assert off["on"] is False and off["count"] == 0
        on = self.call("/api/next/tags/auto/document", "PUT", {"on": True}, expect=200)
        assert on["count"] == 1
        assert self.call("/api/next/tags/auto/nope", "PUT", {"on": True}, expect=404)
        assert self.call("/api/next/tags/auto/document", "PUT", {"on": "yes"}, expect=400)["detail"] == "on"

    def test_system_tag_can_be_recoloured_not_renamed_shared_or_deleted(self):
        auto.apply(self.db, "ana", "document", "file", "notes.txt")
        tag_id = auto.system_tag_id(self.db, "ana", "document", create=False)
        overview = self.call("/api/next/tags")
        assert overview["tags"] == [] and next(r for r in overview["auto"] if r["key"] == "document")["tagId"] == tag_id
        assert self.call(f"/api/next/tags/{tag_id}", "PATCH", {"color": "rose"}, expect=200)["color"] == "rose"
        assert self.call(f"/api/next/tags/{tag_id}", "PATCH", {"name": "Docs"}, expect=400)["detail"] == "automatic"
        assert self.call(f"/api/next/tags/{tag_id}", "PATCH", {"people": ["ben"]}, expect=400)["detail"] == "automatic"
        assert self.call(f"/api/next/tags/{tag_id}", "DELETE", expect=400)["detail"] == "automatic"
        assert self.call("/api/next/tags", "POST", {"name": "✦document"}, expect=400)["detail"] == "name"
        # Ben can't see it.
        assert self.call(f"/api/next/tags/{tag_id}/items", user="ben", expect=404)

    def test_items_untag_and_put_back(self):
        auto.apply(self.db, "ana", "document", "file", "notes.txt", {"kind": "mail.message", "id": "m1", "title": "Invoice", "url": "/mail?m=m1"})
        auto.apply(self.db, "ana", "mentions-me", "mail", "acc/m2", {"kind": "mail.message", "id": "m2", "title": "Hi @ana", "url": "/mail?m=m2"})
        tag_id = auto.system_tag_id(self.db, "ana", "document", create=False)
        seen = self.call(f"/api/next/tags/{tag_id}/items", expect=200)
        assert seen["tag"]["auto"] == "document" and [f["path"] for f in seen["files"]] == ["notes.txt"]
        assert seen["files"][0]["origin"]["title"] == "Invoice"
        mail = self.call(f"/api/next/tags/{auto.system_tag_id(self.db, 'ana', 'mentions-me', create=False)}/items", expect=200)
        assert mail["mail"] == [{"key": "acc/m2", "title": "Hi @ana", "url": "/mail?m=m2", "exists": True, "origin": mail["mail"][0]["origin"], "at": mail["mail"][0]["at"]}]
        self.call(f"/api/next/tags/{tag_id}/items?kind=file&key=notes.txt", "DELETE", expect=200)
        after = self.call(f"/api/next/tags/{tag_id}/items", expect=200)
        assert after["files"] == [] and after["removed"] == [{"kind": "file", "key": "notes.txt"}]
        assert self.call("/api/next/tags/auto/item?kind=file&key=notes.txt", expect=200) == {"tags": [], "removed": ["document"], "hidden": False}
        assert self.call(f"/api/next/tags/{tag_id}/items", "POST", {"kind": "file", "key": "notes.txt"}, expect=200) == {"restored": True}
        assert self.call("/api/next/tags/auto/item?kind=file&key=notes.txt", expect=200)["tags"] == ["document"]
        assert self.call(f"/api/next/tags/{tag_id}/items", "POST", {"kind": "file", "key": "nothing.txt"}, expect=404)

    def test_admin_switch(self):
        auto.apply(self.db, "ana", "photo", "file", "Photos/2026/beach.jpg")
        assert self.call("/api/admin/tags/auto", expect=403)["detail"] == "admin_only"
        assert self.admin("/api/admin/tags/auto", expect=200)["off"] == []
        assert self.admin("/api/admin/tags/auto", "PUT", {"off": ["photo"]}, expect=200)["off"] == ["photo"]
        assert self.call("/api/next/tags/auto/photo", "PUT", {"on": True}, expect=409)["detail"] == "admin_off"
        assert next(r for r in self.call("/api/next/tags/auto")["rules"] if r["key"] == "photo")["adminOff"] is True
        assert self.admin("/api/admin/tags/auto", "PUT", {"off": ["nope"]}, expect=400)["detail"] == "off"
        assert json.loads(self.db.execute("SELECT value FROM server_config WHERE key = ?", (auto.ADMIN_KEY,)).fetchone()[0]) == {"keys": ["photo"]}

    def test_groups_on_a_tag_over_http(self):
        tag = self.make("Trip")
        assert tag["groups"] == [] and tag["except"] == []
        bad = self.call(f"/api/next/tags/{tag['id']}", "PATCH", {"groups": ["chat:nope"]}, expect=400)
        assert bad["detail"] == "groups"
        inner = self.make("Inner", people=["ben"])
        nested = self.call(f"/api/next/tags/{tag['id']}", "PATCH", {"groups": [f"tag:{inner['id']}"], "except": ["cleo"]}, expect=200)
        assert [g["id"] for g in nested["groups"]] == [f"tag:{inner['id']}"] and nested["except"] == ["cleo"]
        assert nested["groups"][0]["people"] == ["ana", "ben"] and nested["groups"][0]["members"] == 2
        assert self.call(f"/api/next/tags/{inner['id']}", "PATCH", {"groups": [f"tag:{tag['id']}"]}, expect=400)["detail"] == "loop"
        # Ben is on Trip through Inner.
        assert [t["name"] for t in self.call("/api/next/tags", user="ben")["shared"]] == ["Inner", "Trip"]
        assert self.call(f"/api/next/tags/{tag['id']}/items", user="ben", expect=200)["tag"]["mine"] is False
        assert self.call(f"/api/next/tags/groups/tag:{inner['id']}", user="ben", expect=200)["people"] == ["ana", "ben"]
        assert self.call(f"/api/next/tags/groups/tag:{inner['id']}", user="cleo", expect=404)
        found = self.call("/api/refs/groups?q=inn", user="ben", expect=200)["groups"]
        assert [(g["id"], g["kind"], g["members"]) for g in found] == [(f"tag:{inner['id']}", "tag", 2)]
        assert self.call("/api/refs/groups?q=inn", user="cleo", expect=200) == {"groups": []}
