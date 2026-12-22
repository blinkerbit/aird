"""Devices: pending → approved (by another device or itself), rename, remove, last seen, inactive."""

from __future__ import annotations

from unittest import mock

from aird.next.keys import devices, keylog
from aird.next.keys.schema import ready
from tests.next.keys.support import Device, KeysHttpTest, rand, wrap_for


def state_of(db, device_id):
    row = db.execute("SELECT state FROM e2e_devices WHERE device_id = ?", (device_id,)).fetchone()
    return row[0] if row else None


class Approve(KeysHttpTest):
    def new_phone(self, user="ana"):
        phone = Device(user, name="Pixel 9", platform="android")
        session = self.session_for(user, "phone")
        assert self.call("/api/keys/devices", "POST", {"record": phone.record}, user=user, device=phone.id, session=session,
                         expect=200) == {"id": phone.id}
        return phone, session

    def test_pending_then_approved_by_another_device(self):
        ana = self.turn_on("ana")
        phone, _session = self.new_phone()
        listed = {d["id"]: d for d in self.call("/api/keys/devices", device=ana.device.id, expect=200)}
        assert listed[phone.id]["state"] == "pending" and listed[ana.device.id]["this"] is True
        assert listed[phone.id]["platform"] == "android" and listed[phone.id]["approvedAt"] is None
        assert self.world.events("ana", "device")
        self.world.mails.clear()
        body = {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc)}
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, device=ana.device.id, expect=200)
        row = self.db.execute("SELECT state, approved_by FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()
        assert tuple(row) == ("active", ana.device.id)
        assert keylog.entries(ready(self.db), "ana")[-1]["kind"] == "device-add"
        # The email and the Notifications entry, to ana only, about the phone.
        [mail] = self.world.mails
        assert mail["to"] == "ana.backup@example.test" and "Pixel 9" in mail["body"]
        [note] = self.world.notes
        assert note["username"] == "ana" and note["kind"] == "keys.device" and "Pixel 9" in note["title"]
        assert note["url"] == "/profile/security" and note["group"] == f"keys:device:{phone.id}"
        # Approving again is 409.
        assert self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, device=ana.device.id, expect=409)["error"] == "not_pending"

    def test_self_approve_after_unlocking(self):
        ana = self.turn_on("ana")
        phone, _session = self.new_phone()
        body = {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc), "via": "passphrase"}
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, device=phone.id, expect=200)
        row = self.db.execute("SELECT state, approved_by FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()
        assert tuple(row) == ("active", "self:passphrase")

    def test_self_approve_with_the_kit_reads_as_recovery(self):
        # The web and Android send via "kit"; Devices then says "with the recovery kit".
        ana = self.turn_on("ana")
        phone, _session = self.new_phone()
        body = {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc), "via": "kit"}
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, device=phone.id, expect=200)
        row = self.db.execute("SELECT state, approved_by FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()
        assert tuple(row) == ("active", "self:recovery")

    def test_approve_needs_an_active_device_or_the_device_itself(self):
        ana = self.turn_on("ana")
        phone, _s = self.new_phone()
        tablet = Device("ana", name="Tablet")
        self.call("/api/keys/devices", "POST", {"record": tablet.record}, device=tablet.id, expect=200)
        body = {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc)}
        assert self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, device="", expect=401)["error"] == "bad_device_sig"
        assert self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, device=tablet.id, expect=403)["detail"] == "device_required"
        # Another person's device can't either (devices belong to one person).
        ben = self.turn_on("ben")
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, user="ben", device=ben.device.id, expect=404)
        assert state_of(self.db, phone.id) == "pending"

    def test_approve_checks_the_cert_against_the_current_generation(self):
        ana = self.turn_on("ana")
        phone, _s = self.new_phone()
        from tests.next.keys.support import Gen

        bad = {"cert": Gen(1).hsign("device", phone.record), "wrap": wrap_for(phone.enc)}
        assert self.call(f"/api/keys/devices/{phone.id}/approve", "POST", bad, device=ana.device.id, expect=422)["error"] == "bad_signature"
        other = Device("ana")
        bad = {"cert": ana.cert(other), "wrap": wrap_for(phone.enc)}
        assert self.call(f"/api/keys/devices/{phone.id}/approve", "POST", bad, device=ana.device.id, expect=422)["error"] == "bad_signature"
        bad = {"cert": ana.cert(phone), "wrap": wrap_for(other.enc)}
        assert self.call(f"/api/keys/devices/{phone.id}/approve", "POST", bad, device=ana.device.id, expect=422)["error"] == "wrong_key"
        assert state_of(self.db, phone.id) == "pending"
        assert self.world.mails == [m for m in self.world.mails if "Encryption is on" in m["subject"]]

    def test_pending_device_rules(self):
        early = Device("ana")
        self.call("/api/keys/devices", "POST", {"record": early.record}, device=early, expect=409)  # not on
        self.turn_on("ana")
        phone = Device("ana")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=200)
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=200)  # the same record again is fine
        changed = phone.record | {"name": "Other"}
        assert self.call("/api/keys/devices", "POST", {"record": changed}, device=phone, expect=409)["error"] == "exists"
        other = Device("ben")
        assert self.call("/api/keys/devices", "POST", {"record": other.record}, device=other, expect=422)["detail"] == "record.user"
        odd = Device("ana")
        bad = odd.record | {"platform": "ios"}
        assert self.call("/api/keys/devices", "POST", {"record": bad}, device=odd, expect=422)["detail"] == "record.platform"
        bad = odd.record | {"id": "short"}
        assert self.call("/api/keys/devices", "POST", {"record": bad}, device=odd, expect=422)["detail"] == "record.id"
        # The record must be the signing device's own.
        assert self.call("/api/keys/devices", "POST", {"record": Device("ana").record}, device=odd, expect=422)["detail"] == "record.id"

    def test_rename(self):
        ana = self.turn_on("ana")
        self.call(f"/api/keys/devices/{ana.device.id}", "PATCH", {"name": "Work laptop"}, expect=200)
        [device] = self.call("/api/keys/devices")
        assert device["name"] == "Work laptop"
        self.call(f"/api/keys/devices/{ana.device.id}", "PATCH", {"name": ""}, expect=422)
        self.call(f"/api/keys/devices/{rand(16)}", "PATCH", {"name": "x"}, expect=404)


class Remove(KeysHttpTest):
    def test_remove_revokes_sessions_and_sets_rotate_needed(self):
        ana = self.turn_on("ana")
        phone = Device("ana", name="Pixel")
        phone_session = self.session_for("ana", "phone")
        other_session = self.session_for("ana", "other")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone.id, session=phone_session, expect=200)
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc)},
                  device=ana.device.id, expect=200)
        # The phone also used a second session; both are linked to it.
        self.call("/api/keys/me", device=phone.id, session=other_session, expect=200)
        assert self.db.execute("SELECT COUNT(*) FROM e2e_device_sessions WHERE device_id = ?", (phone.id,)).fetchone()[0] == 2
        answer = self.call(f"/api/keys/devices/{phone.id}", "DELETE", device=ana.device.id, expect=200)
        assert answer == {"removed": True, "wasActive": True, "left": False}
        alive = {r[0] for r in self.db.execute("SELECT id FROM user_sessions WHERE username = 'ana'")}
        assert phone_session not in alive and other_session not in alive
        assert self.sessions["ana:"] in alive, "ana's own laptop session stays"
        row = self.db.execute("SELECT state, wrap_json FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()
        assert row["state"] == "removed" and row["wrap_json"] is None
        assert self.call("/api/keys/me", device=ana.device.id)["rotateNeeded"] is True
        entries = keylog.entries(ready(self.db), "ana")
        assert entries[-1]["kind"] == "device-remove" and entries[-1]["subject"] == phone.id
        assert {"type": "rotate"} in self.world.events("ana")
        # The removed device is told so on any keys call; it can't come back with the same id.
        assert self.call("/api/keys/me", device=phone.id, expect=401) == {"error": "device_removed"}
        assert self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=401)["error"] == "device_removed"
        assert [d["id"] for d in self.call("/api/keys/devices")] == [ana.device.id]
        # Removing again is fine.
        assert self.call(f"/api/keys/devices/{phone.id}", "DELETE", expect=200)["wasActive"] is False

    def test_removing_a_pending_device(self):
        self.turn_on("ana")
        phone = Device("ana")
        session = self.session_for("ana", "thief")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone.id, session=session, expect=200)
        assert self.call(f"/api/keys/devices/{phone.id}", "DELETE", expect=200)["wasActive"] is False
        assert self.call("/api/keys/me")["rotateNeeded"] is False, "a pending device never had keys"
        assert self.db.execute("SELECT COUNT(*) FROM user_sessions WHERE id = ?", (session,)).fetchone()[0] == 0

    def test_unknown_device(self):
        self.turn_on("ana")
        self.call(f"/api/keys/devices/{rand(16)}", "DELETE", expect=404)


class Seen(KeysHttpTest):
    def test_last_seen_at_most_once_a_minute(self):
        ana = self.turn_on("ana")
        self.db.execute("UPDATE e2e_devices SET last_seen = 1000")
        self.db.commit()
        self.call("/api/keys/me", device=ana.device.id, headers={"X-Forwarded-For": "203.0.113.9"})
        first = self.db.execute("SELECT last_seen, last_ip FROM e2e_devices").fetchone()
        assert first["last_seen"] > 1000 and first["last_ip"]
        with mock.patch.object(devices, "write", side_effect=AssertionError("no write within a minute")):
            self.call("/api/keys/me", device=ana.device.id, expect=200)

    def test_unknown_or_malformed_device_headers_are_ignored(self):
        self.turn_on("ana")
        self.call("/api/keys/me", device=rand(16), expect=200)
        assert self.call("/api/keys/me", device="not a device", expect=200)["state"] == "on"


class Inactive(KeysHttpTest):
    def test_sweep_removes_old_devices(self):
        ana = self.turn_on("ana")
        phone = Device("ana")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=200)
        day = 86_400_000
        now = 400 * day
        self.db.execute("UPDATE e2e_devices SET last_seen = ?, approved_at = ?, created_at = ? WHERE device_id = ?",
                        (now - 181 * day, now - 181 * day, now - 181 * day, ana.device.id))
        self.db.execute("UPDATE e2e_devices SET last_seen = ?, created_at = ? WHERE device_id = ?",
                        (now - 15 * day, now - 15 * day, phone.id))
        self.db.commit()
        done = devices.sweep_inactive(self.db, now=now)
        assert done["removed"] == 2
        assert state_of(self.db, ana.device.id) == "removed" and state_of(self.db, phone.id) == "removed"
        kinds = [e["kind"] for e in keylog.entries(ready(self.db), "ana")]
        assert kinds.count("device-remove") == 1, "only the active device had been added"

    def test_admin_days_are_used(self):
        ana = self.turn_on("ana")
        from aird.next.keys.schema import set_value

        set_value(self.db, "inactive_days", 30)
        day = 86_400_000
        now = 400 * day
        self.db.execute("UPDATE e2e_devices SET last_seen = ?, approved_at = ?, created_at = ?", (now - 31 * day,) * 3)
        self.db.commit()
        assert devices.sweep_inactive(self.db, now=now)["removed"] == 1
        assert state_of(self.db, ana.device.id) == "removed"

    def test_stale_session_links_are_pruned(self):
        self.turn_on("ana")
        self.db.execute("DELETE FROM user_sessions")
        self.db.commit()
        assert devices.sweep_inactive(self.db)["pruned"] == 1
        assert self.db.execute("SELECT COUNT(*) FROM e2e_device_sessions").fetchone()[0] == 0


class Leaving(KeysHttpTest):
    """DELETE /api/keys/devices/<id>?leaving=1 from that device: removed on sign-out, no rotation."""

    def setUp(self):
        super().setUp()
        self.ana = self.turn_on("ana")
        self.phone = Device("ana", name="Pixel")
        self.phone_session = self.session_for("ana", "phone")
        self.call("/api/keys/devices", "POST", {"record": self.phone.record}, device=self.phone, session=self.phone_session, expect=200)
        self.call(f"/api/keys/devices/{self.phone.id}/approve", "POST",
                  {"cert": self.ana.cert(self.phone), "wrap": wrap_for(self.phone.enc)}, device=self.ana.device, expect=200)
        self.world.published.clear()

    def test_the_device_leaves_without_a_rotation(self):
        path = f"/api/keys/devices/{self.phone.id}?leaving=1"
        answer = self.call(path, "DELETE", device=self.phone, session=self.phone_session, expect=200)
        assert answer == {"removed": True, "wasActive": True, "left": True}
        assert state_of(self.db, self.phone.id) == "removed"
        assert self.db.execute("SELECT COUNT(*) FROM user_sessions WHERE id = ?", (self.phone_session,)).fetchone()[0] == 0
        assert self.call("/api/keys/me", device=self.ana.device)["rotateNeeded"] is False
        assert self.world.events("ana", "rotate") == [] and self.world.events("ana", "device")
        entries = keylog.entries(ready(self.db), "ana")
        last = entries[-1]
        assert (last["kind"], last["subject"], last["why"]) == ("device-remove", self.phone.id, "left")
        assert keylog.check_chain(entries)
        assert all("why" not in e for e in entries[:-1])
        # Readers see it in the log and among the removed devices.
        [ana] = self.call("/api/keys/people?u=ana", user="ben")["people"]
        assert ana["log"][-1]["why"] == "left"

    def test_from_another_device_or_without_the_flag_it_rotates(self):
        path = f"/api/keys/devices/{self.phone.id}?leaving=1"
        assert self.call(path, "DELETE", device=self.ana.device, expect=200)["left"] is False
        assert self.call("/api/keys/me", device=self.ana.device)["rotateNeeded"] is True
        assert "why" not in keylog.entries(ready(self.db), "ana")[-1]

    def test_its_own_delete_without_leaving_rotates(self):
        assert self.call(f"/api/keys/devices/{self.phone.id}", "DELETE", device=self.phone, expect=200)["left"] is False
        assert self.call("/api/keys/me", device=self.ana.device)["rotateNeeded"] is True

    def test_the_query_is_signed(self):
        from aird.next.keys import reqsig

        header = self.phone.sign("DELETE", f"/api/keys/devices/{self.phone.id}", b"")
        answer = self.call(f"/api/keys/devices/{self.phone.id}?leaving=1", "DELETE", device=self.phone,
                           headers={reqsig.HEADER: header}, expect=401)
        assert answer["detail"] == "signature"
        assert state_of(self.db, self.phone.id) == "active"


class PeopleRemoved(KeysHttpTest):
    def test_removed_devices_are_listed_with_their_cert(self):
        ana = self.turn_on("ana")
        phone = Device("ana", name="Pixel")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=200)
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc)}, expect=200)
        never = Device("ana", name="Never approved")
        self.call("/api/keys/devices", "POST", {"record": never.record}, device=never, expect=200)
        before = self.raw("/api/keys/people?u=ana", user="ben").headers["ETag"]
        self.call(f"/api/keys/devices/{phone.id}", "DELETE", expect=200)
        self.call(f"/api/keys/devices/{never.id}", "DELETE", expect=200)
        [person] = self.call("/api/keys/people?u=ana", user="ben")["people"]
        active = [d for d in person["devices"] if "state" not in d]
        removed = [d for d in person["devices"] if d.get("state") == "removed"]
        assert [d["record"]["id"] for d in active] == [ana.device.id]
        assert len(removed) == 1, "a device removed while pending never signed anything"
        gone = removed[0]
        assert gone["record"] == phone.record and gone["cert"]["ed"] == ana.cert(phone)["ed"]
        assert set(gone) == {"record", "cert", "state", "removedAt"}
        row = self.db.execute("SELECT removed_at FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()
        assert gone["removedAt"] == row[0]
        assert self.raw("/api/keys/people?u=ana", user="ben").headers["ETag"] != before
