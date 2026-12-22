"""The Notifications feed: merging, reading, filters, settings, and the features that feed it."""

from __future__ import annotations

import sqlite3
from types import SimpleNamespace
from unittest import mock

import pytest

import aird.constants as constants
from aird.next.core import settings
from aird.next.notifications import feeders, store


@pytest.fixture
def db(tmp_path, monkeypatch):
    from aird.db import init_db
    from aird.plugins.collab.schema import ensure_collab_schema

    path = str(tmp_path / "aird.sqlite3")
    conn = sqlite3.connect(path)
    init_db(conn)
    ensure_collab_schema(conn)
    settings.ensure_schema(conn)
    store.ensure_schema(conn)
    for name in ("ana", "ben", "cleo"):
        conn.execute(
            "INSERT INTO users (username, password_hash, role, created_at, active) VALUES (?,?,?,?,1)",
            (name, "-", "user", "2026-01-01T00:00:00+00:00"),
        )
    conn.commit()
    monkeypatch.setattr(constants, "DB_PATH", path)
    published: list[tuple[str, str]] = []
    monkeypatch.setattr("aird.next.notifications.live._publish", lambda username, kind: published.append((username, kind)))
    delivered: list[dict] = []

    def deliver(**fields):
        delivered.append(fields)
        return "id"

    monkeypatch.setattr("aird.notifications.engine.deliver", deliver)
    conn.row_factory = sqlite3.Row
    yield SimpleNamespace(conn=conn, published=published, delivered=delivered)
    conn.close()


def put(db, user="ben", **fields):
    base = {"kind": "poll.votes", "group": "poll:p1", "title": "Lunch?", "body": "1 new vote", "url": "/polls?id=p1", "actors": ["ana"]}
    base.update(fields)
    return store.put(db.conn, user, **base)


def test_unread_updates_merge_and_read_ones_start_again(db):
    first = put(db, many="{n} new votes")
    second = put(db, actors=["cleo"], many="{n} new votes")
    assert second["id"] == first["id"] and second["count"] == 2 and second["body"] == "2 new votes"
    assert second["actors"] == ["cleo", "ana"] and second["actorCount"] == 2
    assert store.unread_count(db.conn, "ben") == 1
    assert ("ben", "Notification") in db.published
    assert store.mark_read(db.conn, "ben", ids=[first["id"]]) == 0
    third = put(db)
    assert third["id"] != first["id"] and third["count"] == 1


def test_replace_sets_the_count_and_drops_your_own_name(db):
    put(db, kind="list.changes", group="list:l1", count=3, replace=True, actors=["ana", "ben"])
    item = put(db, kind="list.changes", group="list:l1", count=2, replace=True, body="ana made 2 changes")
    assert item["count"] == 2 and item["body"] == "ana made 2 changes" and item["actors"] == ["ana"]


def test_pages_filters_and_bad_input(db):
    for n in range(5):
        put(db, group=f"poll:p{n}")
    put(db, kind="mention", group="mention:c1", title="ana mentioned you")
    page = store.page(db.conn, "ben", limit=4)
    assert len(page["items"]) == 4 and page["next"] and page["unread"] == 6
    rest = store.page(db.conn, "ben", limit=4, before=page["next"])
    assert len(rest["items"]) == 2 and rest["next"] is None
    assert {i["id"] for i in page["items"]}.isdisjoint({i["id"] for i in rest["items"]})
    assert [i["kind"] for i in store.page(db.conn, "ben", filter_="mentions")["items"]] == ["mention"]
    with pytest.raises(ValueError):
        store.page(db.conn, "ben", filter_="nope")
    with pytest.raises(ValueError):
        store.page(db.conn, "ben", before="garbage")
    assert store.page(db.conn, "ana")["items"] == []  # other people's feeds stay theirs


def test_reading_a_group_reads_its_parts(db):
    put(db, kind="list.changes", group="list:l1")
    put(db, kind="list.reminder", group="list:l1:remind:i1")
    put(db, kind="list.changes", group="list:l10")
    assert store.mark_read(db.conn, "ben", group="list:l1") == 1
    assert store.mark_read(db.conn, "ben", everything=True) == 0


def test_settings_push_app_off_and_quiet_hours(db):
    put(db, push=True)
    assert db.delivered[-1]["push"] is True and db.delivered[-1]["push_payload"]["tag"] == "aird-n-poll:p1"
    settings.put_setting(db.conn, "ben", "notify.kinds", {"polls": "app"}, 0)
    put(db, group="poll:p2", push=True)
    assert db.delivered[-1]["push"] is False  # the toast only
    with mock.patch.object(store, "quiet_now", lambda *_a: True):
        settings.put_setting(db.conn, "ben", "notify.kinds", {"polls": "push"}, 1)
        put(db, group="poll:p3", push=True)
        assert db.delivered[-1]["push"] is False
    settings.put_setting(db.conn, "ben", "notify.kinds", {"polls": "off"}, 2)
    assert put(db, group="poll:p4") is None
    store.set_muted(db.conn, "ben", "poll:p5", True)
    settings.put_setting(db.conn, "ben", "notify.kinds", {}, 3)
    count = len(db.delivered)
    assert put(db, group="poll:p5", push=True) is not None and len(db.delivered) == count
    assert store.set_muted(db.conn, "ben", "poll:p5", False) == []


def test_unsafe_urls_are_dropped(db):
    assert put(db, url="https://evil.example/x")["url"] == ""
    assert put(db, group="poll:p9", url="//evil.example/x")["url"] == ""


def test_collab_events_feed_notifications(db):
    from aird.plugins.collab.lists_db import create_list
    from aird.plugins.collab.live import notify_event
    from aird.plugins.collab.polls_db import create_poll

    made = create_list(db.conn, organizer="ana", title="Groceries", kind="todo", visibility="private", items=[], participants=["ben"])
    db.delivered.clear()
    notify_event(db.conn, kind="list", artifact_id=made["id"], actor="ana", preview="Checked an item")
    assert db.delivered == []  # item edits wait for list_activity's alert
    notify_event(db.conn, kind="list", artifact_id=made["id"], actor="", preview="Milk is due", item_id="i1")
    kinds = [i["kind"] for i in store.page(db.conn, "ben")["items"]]
    assert kinds[0] == "list.reminder" and db.delivered[-1]["push"] is True

    poll = create_poll(db.conn, organizer="ben", question="Lunch?", options=["A", "B"], visibility="public", allow_multi=False)
    poll_id = poll["id"] if isinstance(poll, dict) else poll
    notify_event(db.conn, kind="poll", artifact_id=poll_id, actor="ana", preview="Voted", recipients={"ben"})
    notify_event(db.conn, kind="poll", artifact_id=poll_id, actor="cleo", preview="Voted", recipients={"ben"})
    votes = [i for i in store.page(db.conn, "ben")["items"] if i["kind"] == "poll.votes"]
    assert len(votes) == 1 and votes[0]["body"] == "2 new votes" and votes[0]["actors"] == ["cleo", "ana"]


def test_shares_bookings_mentions_and_missed_calls(db):
    feeders.on_share_created(SimpleNamespace(share_id="s1", creator="ana", path_count=3, allowed_users=("ben", "ana"), modify_users=("cleo",)))
    assert store.page(db.conn, "ben")["items"][0]["title"] == "ana shared 3 items with you"
    assert store.page(db.conn, "cleo")["items"][0]["url"] == "/shared/s1"
    assert store.page(db.conn, "ana")["items"] == []
    feeders.on_share_created(SimpleNamespace(share_id="../bad", creator="ana", path_count=1, allowed_users=("ben",)))
    assert len(store.page(db.conn, "ben")["items"]) == 1

    feeders.on_booking("ben", {"kind": "booking.new", "title": "New booking: Sam", "body": "Mon 10:00", "url": "/booking/manage/b1", "entity": {"id": "b1"}})
    feeders.on_booking("ben", {"kind": "booking.cancelled", "title": "Cancelled: Sam", "body": "Mon 10:00", "url": "/booking/manage/b1", "entity": {"id": "b1"}})
    booking = [i for i in store.page(db.conn, "ben", filter_="calendar")["items"]]
    assert len(booking) == 1 and booking[0]["title"] == "Cancelled: Sam"

    from aird.plugins.chat import mentions as chat_mentions

    # One entry per message that mentions you (so an edit or delete can take that one back).
    chat_mentions.notify({"conversation_id": "c1", "id": "m1", "sender_display_name": "Ana"}, sender="ana", usernames=["ben"], preview="hello @ben", conn=db.conn)
    chat_mentions.notify({"conversation_id": "c1", "id": "m2", "sender_display_name": "Cleo"}, sender="cleo", usernames=["ben"], preview="and again", conn=db.conn)
    mentions = store.page(db.conn, "ben", filter_="mentions")["items"]
    assert [m["url"] for m in mentions] == ["/chat?c=c1&m=m2", "/chat?c=c1&m=m1"]
