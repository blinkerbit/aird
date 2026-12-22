"""Tags, end to end (aird.next.tags.e2ee): sealed names stored as given, where they open, who can read them, the migration."""

from __future__ import annotations

import itertools
import json
from typing import Any
from unittest import mock

from aird.next import flags
from aird.next.tags import e2ee
from tests.next.tags.test_api import TagsHttpTest

_count = itertools.count(1)
OLD_APP = "AirdAndroid/3.0.4 (Linux; Android 14)"
NEW_APP = "AirdAndroid/4.0.0 e2ee/1"


def sealed(epoch: int = 1) -> str:
    """A well-formed sealed field (format §6.1); the server never opens it, so any bytes do."""
    n = next(_count)
    # As long as a real one: a short name sealed is about 70 characters.
    return f"e2e1.{epoch}.{'A' * 15}{n % 10}.{'B' * 48}{n:06d}"


class E2EETagsTest(TagsHttpTest):
    """The e2ee flag on, with spaces marked end to end the way the keys package keeps them."""

    flag_on = True

    def setUp(self) -> None:
        super().setUp()
        real = flags.enabled
        patcher = mock.patch.object(flags, "enabled", lambda name: (self.flag_on if name == "e2ee" else real(name)))
        patcher.start()
        self.addCleanup(patcher.stop)
        from aird.next.keys import schema

        schema.ready(self.db)
        self.db.commit()

    def e2e(self, space: str) -> None:
        kind, _sep, ref = space.partition(":")
        with self.db:
            self.db.execute(
                "INSERT OR REPLACE INTO e2e_spaces (space, kind, ref_id, state, epoch, created_at, updated_at) VALUES (?,?,?,'e2e',1,0,0)",
                (space, kind, ref),
            )

    def call_as(self, path: str, agent: str, *, user: str = "ana") -> Any:
        response = self.fetch(path, headers={"Accept": "application/json", "X-Test-User": user, "User-Agent": agent}, raise_error=False)
        return json.loads(response.body)

    def stored(self, tag_id: int) -> str:
        return str(self.db.execute("SELECT name FROM user_tags WHERE id = ?", (tag_id,)).fetchone()[0])


class FlagOffTest(E2EETagsTest):
    flag_on = False

    def test_nothing_changes(self):
        tag = self.make("Family", color="rose")
        assert set(tag) == {"id", "name", "color", "people", "groups", "except", "counts", "createdAt"}
        # A sealed-looking name is just a (too long) name, as before.
        assert self.call("/api/next/tags", "POST", {"name": sealed(), "nameSpace": "self:ana"}, expect=400)["detail"] == "name"
        assert self.call("/api/next/tags/seal", "POST", {"tags": [{"id": tag["id"]}]}, expect=404)["error"] == "disabled"
        with mock.patch("aird.next.keys.members_changed") as changed, mock.patch("aird.next.keys.forget_space") as forgot:
            self.call(f"/api/next/tags/{tag['id']}", "PATCH", {"people": ["ben"]}, expect=200)
            self.call(f"/api/next/tags/{tag['id']}", "DELETE", expect=200)
        changed.assert_not_called()
        forgot.assert_not_called()
        assert self.call("/api/refs/groups?sealed=1", user="ana")["groups"] == []


class SealedNamesTest(E2EETagsTest):
    def test_personal_tags_seal_in_your_own_space(self):
        name = sealed()
        # Until the person's own space is end to end, a sealed name can't be stored, and plain names still work.
        assert self.call("/api/next/tags", "POST", {"name": name, "nameSpace": "self:ana"}, expect=409)["error"] == "not_e2e"
        plain = self.make("Holiday")
        assert plain["name"] == "Holiday" and "nameSpace" not in plain and plain["version"] == e2ee.version("Holiday")

        self.e2e("self:ana")
        refused = self.call("/api/next/tags", "POST", {"name": "Taxes"}, expect=422)
        assert refused["error"] == "plain_rejected"
        assert self.call("/api/next/tags", "POST", {"name": name, "nameSpace": "self:ben"}, expect=400)["detail"] == "nameSpace"
        assert self.call("/api/next/tags", "POST", {"name": name}, expect=400)["detail"] == "nameSpace"
        made = self.make(name, nameSpace="self:ana", color="teal")
        assert made["name"] == name and made["nameSpace"] == "self:ana" and self.stored(made["id"]) == name
        assert "nameReseal" not in made
        # Two sealed names never clash (duplicates are the device's to check).
        other = self.make(sealed(), nameSpace="self:ana")
        assert other["id"] != made["id"]
        # A rename of the plain one has to be sealed now; a colour change doesn't touch the name.
        assert self.call(f"/api/next/tags/{plain['id']}", "PATCH", {"name": "Trips"}, expect=422)["error"] == "plain_rejected"
        assert self.call(f"/api/next/tags/{plain['id']}", "PATCH", {"color": "rose"}, expect=200)["name"] == "Holiday"
        renamed = self.call(f"/api/next/tags/{plain['id']}", "PATCH", {"name": sealed(), "nameSpace": "self:ana"}, expect=200)
        assert renamed["nameSpace"] == "self:ana"
        listed = {tag["id"]: tag for tag in self.call("/api/next/tags")["tags"]}
        assert listed[made["id"]]["nameSpace"] == "self:ana" and listed[made["id"]]["version"] == e2ee.version(name)

    def test_shared_tags_open_only_for_the_people_on_them(self):
        self.e2e("self:ana")
        name = sealed()
        made = self.make(name, nameSpace="self:ana", people=["ben"])
        # Shared, but sealed where only Ana can open it: her device seals it again.
        assert made["nameReseal"] is True
        bens = self.call("/api/next/tags", user="ben")["shared"]
        assert bens == [{"id": made["id"], "name": e2ee.FALLBACK_NAME, "nameLocked": True, "owner": "ana", "color": made["color"], "counts": made["counts"]}]
        assert name not in json.dumps(self.call(f"/api/next/tags/{made['id']}/items", user="ben"))
        assert self.call("/api/next/tags", user="cleo")["shared"] == []

        # Its own space isn't end to end yet (Ben hasn't turned it on): it can't be sealed there, plain is fine.
        assert self.call(f"/api/next/tags/{made['id']}", "PATCH", {"name": sealed(), "nameSpace": f"tag:{made['id']}"}, expect=409)["error"] == "not_e2e"
        plain = self.call(f"/api/next/tags/{made['id']}", "PATCH", {"name": "Family"}, expect=200)
        assert plain["name"] == "Family" and "nameSpace" not in plain
        assert self.db.execute("SELECT COUNT(*) FROM next_tag_names WHERE tag_id = ?", (made["id"],)).fetchone()[0] == 0

        self.e2e(f"tag:{made['id']}")
        assert self.call(f"/api/next/tags/{made['id']}", "PATCH", {"name": "Home"}, expect=422)["error"] == "plain_rejected"
        resealed = self.call(f"/api/next/tags/{made['id']}", "PATCH", {"name": name, "nameSpace": f"tag:{made['id']}"}, expect=200)
        assert resealed["nameSpace"] == f"tag:{made['id']}" and "nameReseal" not in resealed
        bens = self.call("/api/next/tags", user="ben")["shared"]
        assert bens[0]["name"] == name and bens[0]["nameSpace"] == f"tag:{made['id']}"
        his = self.call(f"/api/next/tags/{made['id']}/items", user="ben")
        assert his["tag"]["name"] == name and his["tag"]["nameSpace"] == f"tag:{made['id']}"

    def test_the_space_members_and_membership_changes(self):
        self.e2e("self:ana")
        with mock.patch("aird.next.keys.members_changed") as changed:
            made = self.make(sealed(), nameSpace="self:ana", people=["ben"])
            changed.assert_called_with(mock.ANY, f"tag:{made['id']}")
            changed.reset_mock()
            self.call(f"/api/next/tags/{made['id']}", "PATCH", {"color": "rose"}, expect=200)
            changed.assert_not_called()
            self.call(f"/api/next/tags/{made['id']}", "PATCH", {"people": ["ben", "cleo"]}, expect=200)
            changed.assert_called_with(mock.ANY, f"tag:{made['id']}")
            alone = self.make(sealed(), nameSpace="self:ana")
            assert all(call.args[1] != f"tag:{alone['id']}" for call in changed.call_args_list)
        from aird.next.keys import spaces

        assert spaces.registered()["tag"].members is e2ee.members
        assert e2ee.members(self.db, str(made["id"])) == {"ana", "ben", "cleo"}
        assert e2ee.members(self.db, "999999") == set() and e2ee.members(self.db, "x") == set()

        self.e2e(f"tag:{made['id']}")
        self.call(f"/api/next/tags/{made['id']}", "PATCH", {"name": sealed(), "nameSpace": f"tag:{made['id']}"}, expect=200)
        with mock.patch("aird.next.keys.forget_space") as forgot:
            self.call(f"/api/next/tags/{made['id']}", "DELETE", expect=200)
        forgot.assert_called_with(mock.ANY, f"tag:{made['id']}")
        assert self.db.execute("SELECT COUNT(*) FROM next_tag_names WHERE tag_id = ?", (made["id"],)).fetchone()[0] == 0

    def test_old_android_is_told_to_update(self):
        self.e2e("self:ana")
        made = self.make(sealed(), nameSpace="self:ana")
        old = self.call_as("/api/next/tags", OLD_APP)["tags"]
        assert old[0]["e2e"] == "required-app-update" and old[0]["name"] == made["name"]
        assert "e2e" not in self.call_as("/api/next/tags", NEW_APP)["tags"][0]
        assert self.call_as(f"/api/next/tags/{made['id']}/items", OLD_APP)["tag"]["e2e"] == "required-app-update"

    def test_items_carry_where_sealed_titles_open(self):
        tag = self.make("Trip", people=["ben"])
        title = sealed()
        with self.db:
            self.db.execute(
                "INSERT INTO polls (id, organizer, question, visibility, allow_multi, created_at, updated_at) VALUES ('p1','ana',?,'private',0,'2026-12-10T00:00:00+00:00','2026-12-10T00:00:00+00:00')",
                (title,),
            )
        self.link(tag["id"], "poll", "p1")
        polls = self.call(f"/api/next/tags/{tag['id']}/items")["polls"]
        assert polls == [{"key": "p1", "title": title, "url": "/polls?id=p1", "exists": True, "titleSpace": "poll:p1", "titleField": "question"}]


class GroupsTest(E2EETagsTest):
    def test_group_answers_keep_readable_names(self):
        self.e2e("self:ana")
        name = sealed()
        made = self.make(name, nameSpace="self:ana", people=["ben"])
        groups = self.call("/api/refs/groups")["groups"]
        entry = next(g for g in groups if g["id"] == f"tag:{made['id']}")
        assert entry["name"] == e2ee.FALLBACK_NAME and entry["sealedName"] == name and entry["nameSpace"] == "self:ana"
        assert entry["nameField"] == f"tag:{made['id']}:name"
        assert name.lower() not in entry["token"].lower()
        # A typed query can't match a sealed name here; sealed=1 lists them for the device to match.
        assert self.call("/api/refs/groups?q=fam")["groups"] == []
        assert [g["id"] for g in self.call("/api/refs/groups?q=fam&sealed=1")["groups"]] == [f"tag:{made['id']}"]
        # Ben is on it, but its name is sealed in Ana's own space: only the fallback words.
        his = self.call(f"/api/next/tags/groups/tag:{made['id']}", user="ben")
        assert his["name"] == e2ee.FALLBACK_NAME and "sealedName" not in his and his["people"] == ["ana", "ben"]

    def test_notification_words_never_quote_a_sealed_name(self):
        from aird.next.tags import groups

        self.e2e("self:ana")
        made = self.make(sealed(), nameSpace="self:ana", people=["ben"])
        assert groups._place(self.db, "tag", str(made["id"]))["title"] == e2ee.FALLBACK_TAG
        with self.db:
            self.db.execute(
                "INSERT INTO polls (id, organizer, question, visibility, allow_multi, created_at, updated_at) VALUES ('p9','ana',?,'private',0,'2026-12-10T00:00:00+00:00','2026-12-10T00:00:00+00:00')",
                (sealed(),),
            )
        assert groups._place(self.db, "poll", "p9")["title"] == ""


class AutoTagsTest(E2EETagsTest):
    def test_origins_keep_metadata_only(self):
        from aird.next.tags import auto

        stored = auto._clean_origin({"kind": "chat.conversation", "id": "c1", "title": sealed(), "url": "/chat?c=c1"})
        assert json.loads(stored or "{}") == {"kind": "chat.conversation", "id": "c1", "url": "/chat?c=c1"}
        assert e2ee.clean_origin({"title": sealed(), "id": "x"}) == {"id": "x"}
        assert json.loads(auto._clean_origin({"title": "Family"}) or "{}") == {"title": "Family"}


class MigrationTest(E2EETagsTest):
    def seal(self, *items: dict[str, Any], expect: int = 200, user: str = "ana") -> Any:
        return self.call("/api/next/tags/seal", "POST", {"tags": list(items)}, expect=expect, user=user)

    def test_batches_are_checked_and_safe_to_repeat(self):
        holiday = self.make("Holiday")
        trip = self.make("Trip")
        bens = self.make("Ben's", user="ben")
        self.e2e("self:ana")
        name = sealed()
        reply = self.seal(
            {"id": holiday["id"], "name": name, "nameSpace": "self:ana", "version": e2ee.version("Holiday")},
            {"id": trip["id"], "name": sealed(), "nameSpace": "self:ana", "version": e2ee.version("Old name")},
            {"id": bens["id"], "name": sealed(), "nameSpace": "self:ana", "version": e2ee.version("Ben's")},
            {"id": 424242, "name": sealed(), "nameSpace": "self:ana", "version": "x"},
        )
        assert reply["sealed"] == [holiday["id"]] and reply["stale"] == [trip["id"]] and reply["skipped"] == []
        assert {r["id"] for r in reply["refused"]} == {bens["id"], 424242}
        assert self.stored(holiday["id"]) == name and self.stored(bens["id"]) == "Ben's"
        again = self.seal({"id": holiday["id"], "name": sealed(), "nameSpace": "self:ana", "version": e2ee.version("Holiday")})
        assert again["skipped"] == [holiday["id"]] and self.stored(holiday["id"]) == name
        # Plain text, a space that isn't end to end, too many at once.
        bad = self.seal(
            {"id": trip["id"], "name": "Trip", "nameSpace": "self:ana", "version": e2ee.version("Trip")},
            {"id": trip["id"], "name": sealed(), "nameSpace": f"tag:{trip['id']}", "version": e2ee.version("Trip")},
        )
        assert [r["error"] for r in bad["refused"]] == ["name", "not_e2e"] and self.stored(trip["id"]) == "Trip"
        many = [{"id": trip["id"], "name": sealed(), "nameSpace": "self:ana", "version": "v"}] * 51
        assert self.seal(*many, expect=400)["detail"] == "tags"
        assert self.call("/api/next/tags/seal", "POST", {"tags": [{"id": "1"}]}, expect=400)["detail"] == "tags"

    def test_rate_limited(self):
        from aird.next.keys import KeysError

        tag = self.make("Holiday")
        self.e2e("self:ana")
        with mock.patch("aird.next.keys.check_migration_rate", side_effect=KeysError(429, "rate_limited", "migration")):
            reply = self.seal({"id": tag["id"], "name": sealed(), "nameSpace": "self:ana", "version": e2ee.version("Holiday")}, expect=429)
        assert reply["error"] == "rate_limited" and self.stored(tag["id"]) == "Holiday"
