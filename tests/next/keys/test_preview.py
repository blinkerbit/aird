"""The rollout list: while ``e2ee_preview`` names people, only they (and anyone
already on) see end-to-end encryption in ``GET /api/me``'s flags."""

from __future__ import annotations

from unittest import mock

from aird.db.config import save_json_server_config
from aird.next.core import me
from tests.next.keys.support import KeysHttpTest


class PreviewTest(KeysHttpTest):
    def flags_for(self, user: str) -> dict[str, bool]:
        conn = self.world.connect()
        try:
            with mock.patch("aird.utils.util.get_current_feature_flags", lambda: {"e2ee": True, "lists": True}):
                return me.flag_map(conn, user)
        finally:
            conn.close()

    def set_people(self, people: list[str]) -> None:
        conn = self.world.connect()
        try:
            save_json_server_config(conn, me.E2EE_PREVIEW, {"people": people})
            conn.commit()
        finally:
            conn.close()

    def test_everyone_sees_it_without_a_list(self):
        assert self.flags_for("ben") == {"e2ee": True, "lists": True}

    def test_only_listed_people_see_it(self):
        self.set_people(["ana"])
        assert self.flags_for("ana")["e2ee"] is True
        assert self.flags_for("ben") == {"e2ee": False, "lists": True}

    def test_someone_already_on_keeps_it(self):
        self.turn_on("ben")
        self.set_people(["ana"])
        assert self.flags_for("ben")["e2ee"] is True
        assert self.flags_for("cleo")["e2ee"] is False

    def test_an_empty_list_means_everyone(self):
        self.set_people([])
        assert self.flags_for("cleo")["e2ee"] is True

    def test_flag_off_stays_off(self):
        conn = self.world.connect()
        try:
            with mock.patch("aird.utils.util.get_current_feature_flags", lambda: {"e2ee": False}):
                assert me.flag_map(conn, "ana") == {"e2ee": False}
        finally:
            conn.close()
