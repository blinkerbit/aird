"""The older tag routes with end-to-end names (aird.db.user_tags, user_tag_collab, /api/user-tags):
where a sealed name opens, never matched by name, readable fallback words for everyone else,
and no readable new tag where the person's names are end to end."""

from __future__ import annotations

from aird.db import user_tag_collab, user_tags
from aird.handlers.user_tag_handlers import _plain_refused
from tests.next.tags.test_e2ee import E2EETagsTest, sealed


class OlderRoutesTest(E2EETagsTest):
    def made_sealed(self, *, people=None):
        self.e2e("self:ana")
        name = sealed()
        made = self.make(name, nameSpace="self:ana", **({"people": people} if people else {}))
        return made["id"], name

    def test_the_owner_gets_where_a_sealed_name_opens(self):
        plain = self.make("Plain")  # before Ana's names are end to end
        tag_id, name = self.made_sealed()
        listed = {tag["id"]: tag for tag in user_tags.list_tags_for_owner(self.db, "ana")}
        mine = listed[tag_id]
        assert mine["name"] == name and mine["nameSpace"] == "self:ana" and mine["nameField"] == f"tag:{tag_id}:name"
        assert mine["display_name"] == "🔒 Tag"
        assert "nameSpace" not in user_tags.get_tag(self.db, plain["id"])

    def test_others_get_fallback_words_and_sealed_names_never_match(self):
        assert user_tag_collab.get_user_tag_by_name(self.db, "ana", "Plain") is None
        plain = self.make("Plain")
        tag_id, name = self.made_sealed(people=["ben"])
        assert user_tags.sealed_name_fields(self.db, tag_id, "ana", name, "ben") == {"name": "🔒 Tag", "nameLocked": True, "display_name": "🔒 Tag"}
        assert user_tag_collab.get_user_tag_by_name(self.db, "ana", name) is None
        assert user_tag_collab.get_user_tag_by_name(self.db, "ana", "Plain")["id"] == plain["id"]

    def test_chips_on_a_list_carry_where_the_name_opens(self):
        tag_id, name = self.made_sealed()
        self.link(tag_id, "list", "L1")
        chips = user_tag_collab.tags_for_resource_display(self.db, "ana", "list", "L1", "ana")
        assert chips[0]["name"] == name and chips[0]["nameSpace"] == "self:ana" and chips[0]["display_name"] == "🔒 Tag"
        theirs = user_tag_collab.tags_for_resource_display(self.db, "ana", "list", "L1", "ben")
        assert theirs[0]["name"] == "🔒 Tag" and "nameSpace" not in theirs[0]

    def test_a_readable_new_tag_is_refused_only_once_names_are_end_to_end(self):
        assert _plain_refused(self.db, "ana") is False
        self.e2e("self:ana")
        assert _plain_refused(self.db, "ana") is True


class OlderRoutesFlagOffTest(OlderRoutesTest):
    flag_on = False

    def test_the_owner_gets_where_a_sealed_name_opens(self):
        # With the flag off there are no sealed names to make; plain tags are as before.
        plain = self.make("Plain")
        tag = user_tags.get_tag(self.db, plain["id"])
        assert tag["name"] == "Plain" and tag["display_name"] == "Plain" and "nameSpace" not in tag

    def test_others_get_fallback_words_and_sealed_names_never_match(self):
        plain = self.make("Plain")
        assert user_tag_collab.get_user_tag_by_name(self.db, "ana", "Plain")["id"] == plain["id"]

    def test_chips_on_a_list_carry_where_the_name_opens(self):
        plain = self.make("Plain")
        self.link(plain["id"], "list", "L1")
        chips = user_tag_collab.tags_for_resource_display(self.db, "ana", "list", "L1", "ana")
        assert chips[0]["name"] == "Plain" and "nameSpace" not in chips[0]

    def test_a_readable_new_tag_is_refused_only_once_names_are_end_to_end(self):
        self.e2e("self:ana")
        assert _plain_refused(self.db, "ana") is False
