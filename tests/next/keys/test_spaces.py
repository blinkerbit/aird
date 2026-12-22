"""Spaces: kinds, epochs (stale, missing wraps, not ready), wraps, grants, membership changes and sealed values."""

from __future__ import annotations

import pytest

from aird.next import keys
from aird.next.keys import spaces
from tests.next.keys.support import KeysHttpTest, rand, space_path, wrap_for

#: Members of the test kind ``tst:<id>``; tests change it, then call members_changed (or let the sweep notice).
MEMBERS: dict[str, set[str]] = {}
PUBLIC: set[str] = set()


def _members(conn, ref_id):
    if ref_id == "boom":
        raise RuntimeError("resolver failed")
    return set(MEMBERS.get(ref_id, set()))


keys.register_space_kind("tst", _members, public=lambda conn, ref_id: ref_id in PUBLIC)


def sealed(epoch: int = 1) -> str:
    return f"e2e1.{epoch}.{rand(12)}.{rand(30)}"


class SpaceTest(KeysHttpTest):
    def setUp(self):
        super().setUp()
        MEMBERS.clear()
        PUBLIC.clear()

    def wraps(self, *users):
        return {u: wrap_for(self.person(u).current.enc) for u in users}

    def make_epoch(self, space, user, epoch, members, *, expect=200):
        who = self.person(user)
        body = {**who.epoch(space, epoch), "wraps": self.wraps(*members)}
        return self.call(space_path(space, "/epochs"), "POST", body, user=user, device=who.device.id, expect=expect)


class Epochs(SpaceTest):
    def test_self_space(self):
        ana = self.turn_on("ana")
        state = self.call(space_path("self:ana"), expect=200)
        assert state["state"] == "plain" and state["epoch"] == 0 and state["ready"] is True
        assert state["members"] == [{"user": "ana", "on": True}] and state["waiting"] == []
        assert self.call(space_path("self:ana"), user="ben", expect=403)["error"] == "not_member"
        answer = self.make_epoch("self:ana", "ana", 1, ["ana"])
        assert answer == {"space": "self:ana", "epoch": 1, "ignored": []}
        state = self.call(space_path("self:ana"), device=ana.device.id)
        assert state["state"] == "e2e" and state["epoch"] == 1
        assert state["myWrap"]["epoch"] == 1 and state["myWrap"]["gen"] == 1
        assert state["epochs"][0]["record"]["epoch"] == 1
        assert {"type": "epoch", "space": "self:ana"} in self.world.events("ana")

    def test_stale_epoch_missing_wraps_not_ready(self):
        MEMBERS["a"] = {"ana", "ben", "cleo"}
        self.turn_on("ana")
        self.turn_on("ben")
        space = "tst:a"
        state = self.call(space_path(space))
        assert state["ready"] is False and state["waiting"] == ["cleo"]
        answer = self.make_epoch(space, "ana", 1, ["ana", "ben"], expect=409)
        assert answer["error"] == "not_ready" and answer["waiting"] == ["cleo"]
        self.turn_on("cleo")
        assert self.call(space_path(space))["ready"] is True
        answer = self.make_epoch(space, "ana", 1, ["ana", "ben"], expect=422)
        assert answer == {"error": "missing_wraps", "detail": space, "missing": ["cleo"]}
        assert self.make_epoch(space, "ana", 2, ["ana", "ben", "cleo"], expect=409) == {"error": "stale_epoch", "detail": space, "epoch": 0}
        self.make_epoch(space, "ana", 1, ["ana", "ben", "cleo"])
        assert self.make_epoch(space, "ben", 1, ["ana", "ben", "cleo"], expect=409)["error"] == "stale_epoch"
        self.make_epoch(space, "ben", 2, ["ana", "ben", "cleo"])
        state = self.call(space_path(space), user="cleo")
        assert state["epoch"] == 2 and [e["record"]["epoch"] for e in state["epochs"]] == [2, 1]
        assert [e["record"]["epoch"] for e in self.call(space_path(space, "?before=2"))["epochs"]] == [1]
        assert self.db.execute("SELECT COUNT(*) FROM e2e_wraps WHERE space = ?", (space,)).fetchone()[0] == 3, "newest only"

    def test_epoch_checks(self):
        MEMBERS["a"] = {"ana", "ben"}
        ana = self.turn_on("ana")
        self.turn_on("ben")
        space = "tst:a"
        body = {**ana.epoch(space, 1), "wraps": self.wraps("ana", "ben")}
        # No device header, or someone else's device: 403.
        assert self.call(space_path(space, "/epochs"), "POST", body, device="", expect=401)["error"] == "bad_device_sig"
        # A record signed by someone else.
        forged = dict(body, sig=self.person("ben").current.hsign("epoch", body["record"]))
        assert self.call(space_path(space, "/epochs"), "POST", forged, device=ana.device.id, expect=422)["error"] == "bad_signature"
        # by / dev / space must match.
        other = ana.epoch(space, 1)
        other["record"]["by"] = "ben"
        other["sig"] = ana.current.hsign("epoch", other["record"])
        assert self.call(space_path(space, "/epochs"), "POST", {**other, "wraps": body["wraps"]}, device=ana.device.id,
                         expect=422)["detail"] == "record.by"
        assert self.call(space_path("tst:b", "/epochs"), "POST", body, device=ana.device.id, expect=422)["detail"] == "record.space"
        # A wrap for the wrong key.
        bad = dict(body, wraps={"ana": wrap_for(ana.current.enc), "ben": wrap_for(rand(1216))})
        assert self.call(space_path(space, "/epochs"), "POST", bad, device=ana.device.id, expect=422)["error"] == "wrong_key"
        # Not a member.
        dee = self.turn_on("dee")
        theirs = {**dee.epoch(space, 1), "wraps": self.wraps("ana", "ben")}
        assert self.call(space_path(space, "/epochs"), "POST", theirs, user="dee", device=dee.device.id, expect=403)["error"] == "not_member"
        # Wraps for people outside the space are ignored, never stored.
        extra = dict(body, wraps=self.wraps("ana", "ben", "dee"))
        assert self.call(space_path(space, "/epochs"), "POST", extra, device=ana.device.id, expect=200)["ignored"] == ["dee"]
        assert self.db.execute("SELECT COUNT(*) FROM e2e_wraps WHERE member = 'dee'").fetchone()[0] == 0
        assert self.db.execute("SELECT COUNT(*) FROM e2e_spaces WHERE space = ?", (space,)).fetchone()[0] == 1

    def test_public_items_never_become_end_to_end(self):
        MEMBERS["p"] = {"ana"}
        PUBLIC.add("p")
        self.turn_on("ana")
        state = self.call(space_path("tst:p"))
        assert state["public"] is True and state["ready"] is False

    def test_unknown_kind_and_bad_ids(self):
        self.turn_on("ana")
        assert self.call(space_path("nope:x"), expect=404)["error"] == "unknown_kind"
        assert self.call(space_path("no colon"), expect=422)["error"] == "malformed"

    def test_legacy_epoch_zero_for_chat(self):
        from tests.next.keys.support import wrap_for as wf

        previous = spaces._kinds.get("chat")  # noqa: SLF001 - a section may have registered the real one
        keys.register_space_kind("chat", lambda conn, cid: MEMBERS.get(cid, set()))
        try:
            MEMBERS["c1"] = {"ana"}
            ana = self.turn_on("ana")
            body = {**ana.epoch("chat:c1", 1), "wraps": {"ana": wf(ana.current.enc)}, "legacy": {"epoch0": ana.epoch("chat:c1", 0)}}
            self.call(space_path("chat:c1", "/epochs"), "POST", body, device=ana.device.id, expect=200)
            epochs = [e["record"]["epoch"] for e in self.call(space_path("chat:c1"))["epochs"]]
            assert epochs == [1, 0]
            body = {**ana.epoch("tst:x", 1), "wraps": {"ana": wf(ana.current.enc)}, "legacy": {"epoch0": ana.epoch("tst:x", 0)}}
            MEMBERS["x"] = {"ana"}
            assert self.call(space_path("tst:x", "/epochs"), "POST", body, device=ana.device.id, expect=422)["detail"] == "legacy"
        finally:
            if previous is None:
                spaces._kinds.pop("chat", None)  # noqa: SLF001
            else:
                spaces._kinds["chat"] = previous  # noqa: SLF001

    def test_batch(self):
        MEMBERS["a"] = {"ana"}
        self.turn_on("ana")
        self.make_epoch("self:ana", "ana", 1, ["ana"])
        self.make_epoch("self:ana", "ana", 2, ["ana"])
        answer = self.call("/api/keys/spaces/batch", "POST", {"spaces": ["self:ana", "tst:a", "self:ben", "bad", 5]}, expect=200)
        found = {item["space"]: item for item in answer["spaces"]}
        assert [e["record"]["epoch"] for e in found["self:ana"]["epochs"]] == [2], "newest epoch only"
        assert found["tst:a"]["state"] == "plain"
        assert found["self:ben"] == {"space": "self:ben", "error": "not_member"}
        assert found["bad"]["error"] == "malformed"
        assert self.call("/api/keys/spaces/batch", "POST", {"spaces": ["self:ana"] * 201}, expect=413)


class Grants(SpaceTest):
    def test_someone_added_gets_a_grant_that_a_key_holder_fills(self):
        MEMBERS["a"] = {"ana", "ben"}
        self.turn_on("ana")
        ben = self.turn_on("ben")
        cleo = self.turn_on("cleo")
        self.make_epoch("tst:a", "ana", 1, ["ana", "ben"])
        self.world.published.clear()
        MEMBERS["a"].add("cleo")
        keys.members_changed(self.db, "tst:a")
        assert self.db.execute("SELECT member FROM e2e_grants WHERE space = 'tst:a'").fetchall()[0][0] == "cleo"
        assert {"type": "grant", "space": "tst:a"} in self.world.events("ana")
        assert self.world.events("cleo", "grant") == [], "cleo can't fill her own grant"
        # Ana and Ben see it; Cleo (no key yet) doesn't.
        grants = self.call("/api/keys/grants", user="ben")
        assert grants["grants"] == [{"space": "tst:a", "epoch": 1, "members": ["cleo"]}]
        assert self.call("/api/keys/grants", user="cleo")["grants"] == []
        assert self.call(space_path("tst:a"), user="cleo").get("myWrap") is None
        # Ben fills it; a wrap for Ana (who has one) is skipped.
        answer = self.call(space_path("tst:a", "/wraps"), "POST", {"epoch": 1, "wraps": self.wraps("cleo", "ana")}, user="ben",
                           device=ben.device.id, expect=200)
        assert answer["filled"] == ["cleo"] and answer["skipped"] == ["ana"]
        assert self.call(space_path("tst:a"), user="cleo", device=cleo.device.id)["myWrap"]["epoch"] == 1
        assert self.call("/api/keys/grants", user="ben")["grants"] == []
        assert {"type": "grant", "space": "tst:a"} in self.world.events("cleo")
        # Stale epoch, and a caller without the key.
        assert self.call(space_path("tst:a", "/wraps"), "POST", {"epoch": 2, "wraps": {}}, user="ben", device=ben.device.id,
                         expect=409)["error"] == "stale_epoch"

    def test_only_key_holders_fill(self):
        MEMBERS["a"] = {"ana", "ben"}
        self.turn_on("ana")
        ben = self.turn_on("ben")
        self.make_epoch("tst:a", "ana", 1, ["ana", "ben"])
        self.db.execute("DELETE FROM e2e_wraps WHERE member = 'ben'")
        self.db.commit()
        answer = self.call(space_path("tst:a", "/wraps"), "POST", {"epoch": 1, "wraps": self.wraps("ben")}, user="ben",
                           device=ben.device.id, expect=403)
        assert answer["error"] == "no_key"

    def test_someone_removed_loses_their_wrap_and_the_space_rotates(self):
        MEMBERS["a"] = {"ana", "ben", "cleo"}
        for name in ("ana", "ben", "cleo"):
            self.turn_on(name)
        self.make_epoch("tst:a", "ana", 1, ["ana", "ben", "cleo"])
        self.world.published.clear()
        MEMBERS["a"].discard("cleo")
        keys.members_changed(self.db, "tst:a")
        assert self.db.execute("SELECT COUNT(*) FROM e2e_wraps WHERE member = 'cleo'").fetchone()[0] == 0
        state = keys.space_state(self.db, "tst:a")
        assert state.rotate_needed and state.e2e and state.members == ("ana", "ben")
        assert {"type": "rotate", "space": "tst:a"} in self.world.events("ben")
        assert self.call("/api/keys/grants", user="ana")["rotate"] == ["tst:a"]
        assert self.call(space_path("tst:a"), user="cleo", expect=403)["error"] == "not_member"
        # The next epoch (for the two who are left) clears it.
        self.make_epoch("tst:a", "ben", 2, ["ana", "ben"])
        assert keys.space_state(self.db, "tst:a").rotate_needed is False
        assert self.call("/api/keys/grants", user="ana")["rotate"] == []

    def test_ready_is_announced_when_the_last_member_turns_on(self):
        MEMBERS["a"] = {"ana", "ben"}
        self.turn_on("ana")
        keys.members_changed(self.db, "tst:a")
        assert self.call("/api/keys/grants")["ready"] == []
        self.world.published.clear()
        self.turn_on("ben")  # setup looks again at the spaces ben is in
        assert {"type": "ready", "space": "tst:a"} in self.world.events("ana")
        assert self.call("/api/keys/grants")["ready"] == [{"space": "tst:a", "kind": "tst"}]
        self.make_epoch("tst:a", "ana", 1, ["ana", "ben"])
        assert self.call("/api/keys/grants")["ready"] == []

    def test_a_newcomer_who_is_off_makes_the_space_not_ready_but_it_stays_e2e(self):
        MEMBERS["a"] = {"ana"}
        self.turn_on("ana")
        self.make_epoch("tst:a", "ana", 1, ["ana"])
        MEMBERS["a"].add("dee")
        keys.members_changed(self.db, "tst:a")
        state = keys.space_state(self.db, "tst:a")
        assert state.e2e and not state.ready and state.waiting == ["dee"]
        assert self.db.execute("SELECT COUNT(*) FROM e2e_grants").fetchone()[0] == 0
        self.turn_on("dee")
        assert self.db.execute("SELECT member FROM e2e_grants").fetchone()[0] == "dee"

    def test_a_failing_resolver_changes_nothing(self):
        self.turn_on("ana")
        keys.members_changed(self.db, "tst:boom")  # logged, not raised
        assert self.db.execute("SELECT COUNT(*) FROM e2e_spaces").fetchone()[0] == 0

    def test_grants_when_off(self):
        assert self.call("/api/keys/grants", user="eve") == {"grants": [], "ready": [], "rotate": []}


class Sealed(SpaceTest):
    def test_require_sealed(self):
        MEMBERS["a"] = {"ana"}
        self.turn_on("ana")
        keys.require_sealed(self.db, "tst:a", {"title": "plain is fine before epoch 1"})
        self.make_epoch("tst:a", "ana", 1, ["ana"])
        keys.require_sealed(self.db, "tst:a", {"title": sealed(), "notes": "", "due": None})
        with pytest.raises(keys.PlainRejected) as caught:
            keys.require_sealed(self.db, "tst:a", {"title": "Groceries", "notes": sealed(), "labels": ["x"]})
        assert caught.value.status_code == 422 and caught.value.code == "plain_rejected"
        assert caught.value.fields == ["title", "labels"]

    def test_is_sealed(self):
        assert keys.is_sealed(sealed())
        assert keys.is_sealed(f"e2e1.0.{rand(12)}.{rand(16)}")
        for bad in ("hello", f"e2e1.x.{rand(12)}.{rand(30)}", f"e2e1.1.{rand(11)}.{rand(30)}", f"e2e1.1.{rand(12)}.{rand(10)}",
                    f"e2e2.1.{rand(12)}.{rand(30)}", None, 5):
            assert not keys.is_sealed(bad), bad

    def test_sealed_push(self):
        good = {"v": 1, "space": "list:abc", "e": 3, "iv": rand(12), "ct": rand(64)}
        assert keys.sealed_push(good) == good
        assert keys.sealed_push({**good, "extra": "dropped"}) == good
        for bad in (None, {**good, "v": 2}, {**good, "e": -1}, {**good, "iv": rand(11)}, {**good, "ct": rand(4000)},
                    {**good, "space": "nope"}, {**good, "e": True}):
            assert keys.sealed_push(bad) is None

    def test_space_state_and_forget(self):
        MEMBERS["a"] = {"ana", "ben"}
        self.turn_on("ana")
        state = keys.space_state(self.db, "tst:a")
        assert not state.e2e and state.waiting == ["ben"] and not state.ready
        assert keys.is_on(self.db, "ana") and not keys.is_on(self.db, "ben")
        MEMBERS["a"] = {"ana"}
        self.make_epoch("tst:a", "ana", 1, ["ana"])
        keys.forget_space(self.db, "tst:a")
        for table in ("e2e_spaces", "e2e_epochs", "e2e_wraps", "e2e_space_members"):
            assert self.db.execute(f"SELECT COUNT(*) FROM {table} WHERE space = 'tst:a'").fetchone()[0] == 0
        keys.require_sealed(self.db, "tst:a", {"title": "plain again"})

    def test_members_changed_inside_a_callers_transaction(self):
        MEMBERS["a"] = {"ana"}
        self.turn_on("ana")
        self.db.execute("UPDATE users SET email = 'x@example.test' WHERE username = 'ben'")
        assert self.db.in_transaction
        keys.members_changed(self.db, "tst:a")
        assert not self.db.in_transaction, "joined and committed"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_space_members WHERE space = 'tst:a'").fetchone()[0] == 1


def test_register_space_kind_checks_the_name():
    with pytest.raises(ValueError):
        keys.register_space_kind("Bad Kind", lambda conn, ref: set())
    assert "self" in spaces.registered() and "vault" in spaces.registered()


class Concurrent(SpaceTest):
    def test_two_devices_racing_for_the_next_epoch(self):
        # Free-threaded Python: two writers really run at once; BEGIN IMMEDIATE lets one win.
        import threading

        from aird.next.keys.schema import connect

        MEMBERS["r"] = {"ana", "ben"}
        ana = self.turn_on("ana")
        ben = self.turn_on("ben")
        bodies = {
            "ana": {**ana.epoch("tst:r", 1), "wraps": self.wraps("ana", "ben")},
            "ben": {**ben.epoch("tst:r", 1), "wraps": self.wraps("ana", "ben")},
        }
        results: dict[str, object] = {}
        start = threading.Barrier(2)

        def run(user):
            conn = connect()
            try:
                start.wait()
                results[user] = spaces.new_epoch(conn, "tst:r", user, self.person(user).device.id, bodies[user])
            except Exception as err:  # noqa: BLE001
                results[user] = err
            finally:
                conn.close()

        threads = [threading.Thread(target=run, args=(u,)) for u in ("ana", "ben")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        wins = [u for u, r in results.items() if isinstance(r, dict)]
        losses = [r for r in results.values() if not isinstance(r, dict)]
        assert len(wins) == 1 and len(losses) == 1, results
        assert getattr(losses[0], "code", None) == "stale_epoch"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_epochs WHERE space = 'tst:r'").fetchone()[0] == 1
        assert self.db.execute("SELECT by FROM e2e_wraps WHERE space = 'tst:r' GROUP BY by").fetchall()[0][0] == wins[0]
