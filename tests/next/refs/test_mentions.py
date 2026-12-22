"""Mentions: who is told, once, never the writer or people who can't open the place, and taking it back."""

from __future__ import annotations

import time

from aird.next.refs import mentions, places, registry, uses
from tests.next.refs.support import make_list, notifications

PLACE = (places.LIST, "L1")


def mention(conn, before, after, *, author="ana", may_view=None, excerpt="", title="Groceries", place=PLACE):
    return mentions.on_text(conn, author=author, place_kind=place[0], place_id=place[1], place_title=title,
                            url="/lists?id=L1", before=before, after=after, may_view=may_view, excerpt=excerpt or after)


def test_newly_mentioned_people_are_told_once(conn, world):
    told = mention(conn, "", "@ben and @cleo, and @ben again")
    assert told == ["ben", "cleo"]
    [item] = notifications(conn, "ben", "mention")
    assert item["title"] == "ana mentioned you in Groceries"
    assert item["url"] == "/lists?id=L1"
    assert item["group_key"] == mentions.group_key(*PLACE)
    assert len(world.delivered) == 2, "pushed (to the recorder)"
    # an edit that keeps them mentioned tells nobody again
    assert mention(conn, "@ben and @cleo", "@ben and @cleo, edited") == []
    assert len(notifications(conn, "ben", "mention")) == 1


def test_never_the_writer_never_switched_off_accounts_or_strangers(conn):
    assert mention(conn, "", "@ana @eve @nobody @dee") == ["dee"]


def test_only_people_who_may_open_the_place(conn):
    assert mention(conn, "", "@ben @cleo", may_view=lambda u: u == "cleo") == ["cleo"]
    assert notifications(conn, "ben") == []


def test_a_failing_may_view_means_no(conn):
    def broken(username):
        raise RuntimeError("x")

    assert mention(conn, "", "@ben", may_view=broken) == []


def test_group_mentions_expand_and_count_each_person_once(conn, world):
    world.groups = {"chat:c1": {"ana", "ben", "cleo"}, "tag:7": {"cleo", "dee"}}
    family = registry.mint(conn, kind="group", target_id="chat:c1", owner="", title="Family")
    team = registry.mint(conn, kind="group", target_id="tag:7", owner="", title="Team")
    told = mention(conn, "", f"@@{family} @@{team} @ben")
    assert told == ["ben", "cleo", "dee"], "the writer is skipped even inside a group"
    assert len(notifications(conn, "cleo", "mention")) == 1


def test_group_mentions_without_the_groups_package_tell_nobody(conn):
    family = registry.mint(conn, kind="group", target_id="chat:c1", owner="", title="Family")
    assert mention(conn, "", f"@@{family}") == []


def test_take_back_within_a_minute(conn):
    mention(conn, "", "@ben")
    assert len(notifications(conn, "ben", "mention")) == 1
    mention(conn, "@ben", "oops, nobody")
    assert notifications(conn, "ben", "mention") == []
    assert conn.execute("SELECT COUNT(*) FROM ref_mention_log").fetchone()[0] == 0


def test_no_take_back_after_a_minute(conn, monkeypatch):
    mention(conn, "", "@ben")
    later = time.time() + mentions.TAKE_BACK_S + 5
    monkeypatch.setattr("aird.next.refs.mentions.now_ms", lambda: int(later * 1000))
    mention(conn, "@ben", "nobody")
    assert len(notifications(conn, "ben", "mention")) == 1


def test_take_back_leaves_read_notifications(conn):
    mention(conn, "", "@ben")
    conn.execute("UPDATE notifications SET read_at = 1 WHERE username = 'ben'")
    conn.commit()
    mention(conn, "@ben", "")
    assert len(notifications(conn, "ben", "mention")) == 1


def test_flag_off_sends_nothing_but_still_takes_back(conn, world):
    mention(conn, "", "@ben")
    world.flags_on.discard("references")
    assert mention(conn, "", "@cleo") == []
    mention(conn, "@ben", "")
    assert notifications(conn, "ben", "mention") == [] and notifications(conn, "cleo") == []


def test_the_body_shows_titles_for_each_reader(conn):
    groceries = make_list(conn, people=["ben"])
    mention(conn, "", "@ben @cleo", excerpt=f"@ben @cleo tick $${groceries['slug']}")
    assert notifications(conn, "ben", "mention")[0]["body"] == "ben cleo tick Groceries"
    assert notifications(conn, "cleo", "mention")[0]["body"] == f"ben cleo tick {groceries['slug']}"


def test_mentions_switched_off_by_the_reader_are_not_stored(conn):
    from aird.next.core import settings

    settings.put_setting(conn, "ben", "notify.kinds", {"mentions": "off"}, 0)
    assert mention(conn, "", "@ben @cleo") == ["cleo"]
    assert notifications(conn, "ben") == []


def test_on_removed_takes_back_everything_and_drops_references(conn, world):
    mention(conn, "", "@ben @cleo")
    uses.set_uses(conn, place_kind=PLACE[0], place_id=PLACE[1], author="ana", text_or_tokens="@ben @cleo")
    assert mentions.on_removed(conn, *PLACE) == 2
    assert notifications(conn, "ben") == [] and notifications(conn, "cleo") == []
    assert conn.execute("SELECT COUNT(*) FROM ref_uses").fetchone()[0] == 0


def test_places_are_separate(conn):
    mention(conn, "", "@ben", place=(places.LIST, "L1"))
    mention(conn, "", "@ben", place=(places.POLL, "P1"))
    assert len(notifications(conn, "ben", "mention")) == 2
    mention(conn, "@ben", "", place=(places.POLL, "P1"))
    [left] = notifications(conn, "ben", "mention")
    assert left["group_key"] == mentions.group_key(places.LIST, "L1")


def test_prune_forgets_old_logs(conn, monkeypatch):
    mention(conn, "", "@ben")
    later = time.time() + (mentions.LOG_DAYS + 1) * 86400
    monkeypatch.setattr("aird.next.refs.mentions.now_ms", lambda: int(later * 1000))
    mentions.prune(conn)
    assert conn.execute("SELECT COUNT(*) FROM ref_mention_log").fetchone()[0] == 0
