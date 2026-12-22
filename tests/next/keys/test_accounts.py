"""Setup, /me, unlock methods, rotation, reset, the recovery-kit email and other people's keys."""

from __future__ import annotations

import copy

from aird.next.keys import keylog, verify, wire
from aird.next.keys.schema import ready
from tests.next.keys.support import Device, Gen, KeysHttpTest, rand, wrap_for


def log_of(db, user):
    return keylog.entries(ready(db), user)


class Setup(KeysHttpTest):
    def test_setup_turns_it_on_and_writes_the_log(self):
        ana = self.person("ana")
        session = self.session_for("ana")
        answer = self.call("/api/keys/setup", "POST", ana.setup_body(), device=ana.device.id, session=session, expect=200)
        assert answer == {"state": "on", "gen": 1, "device": ana.device.id}
        entries = log_of(self.db, "ana")
        assert [e["kind"] for e in entries] == ["account", "unlock-set", "unlock-set", "device-add"]
        assert keylog.check_chain(entries)
        assert entries[0]["body"] == wire.digest(ana.bundle()["bundle"])
        assert entries[0]["subject"] == "1" and entries[-1]["subject"] == ana.device.id
        assert entries[-1]["body"] == wire.digest(ana.device.record)
        unlock = next(e for e in entries if e["subject"] == "recovery/kit")
        stored = self.db.execute("SELECT unlock_json FROM e2e_unlocks WHERE kind = 'recovery'").fetchone()[0]
        assert unlock["body"] == wire.digest(verify.unlock_public(__import__("json").loads(stored))), "unlock entries leave the wrap out"
        # The device is active and linked to the session; the "Encryption is on" email went to the recovery address.
        row = self.db.execute("SELECT state, approved_by FROM e2e_devices WHERE device_id = ?", (ana.device.id,)).fetchone()
        assert tuple(row) == ("active", "self:setup")
        assert self.db.execute("SELECT COUNT(*) FROM e2e_device_sessions").fetchone()[0] == 1
        assert [m["to"] for m in self.world.mails] == ["ana.backup@example.test"]
        assert "Encryption is on" in self.world.mails[0]["subject"]
        assert self.world.events("ana", "device")

    def test_setup_twice_is_409_exists(self):
        ana = self.turn_on("ana")
        again = self.call("/api/keys/setup", "POST", ana.setup_body(), device=ana.device.id, expect=409)
        assert again["error"] == "exists"

    def test_setup_checks_signatures_and_shapes(self):
        ana = self.person("ana")
        body = ana.setup_body()
        body["bundle"]["self"] = Gen(1).hsign("bundle", body["bundle"]["bundle"])
        assert self.call("/api/keys/setup", "POST", body, expect=422)["error"] == "bad_signature"
        body = ana.setup_body()
        body["device"]["cert"] = Gen(1).hsign("device", ana.device.record)
        assert self.call("/api/keys/setup", "POST", body, expect=422) == {"error": "bad_signature", "detail": "device.cert"}
        body = ana.setup_body()
        body["bundle"]["bundle"]["enc"] = rand(1215)
        assert self.call("/api/keys/setup", "POST", body, expect=422) == {"error": "malformed", "detail": "bundle.bundle.enc"}
        body = ana.setup_body()
        body["bundle"]["bundle"]["pq"] = rand(100)
        assert self.call("/api/keys/setup", "POST", body, expect=422)["detail"] == "bundle.bundle.pq"
        body = ana.setup_body()
        body["device"]["cert"]["pq"] = rand(3308)
        assert self.call("/api/keys/setup", "POST", body, expect=422)["detail"] == "device.cert.pq"
        body = ana.setup_body()
        body["device"]["wrap"] = wrap_for(rand(1216))
        assert self.call("/api/keys/setup", "POST", body, expect=422) == {"error": "wrong_key", "detail": "device.wrap"}
        body = ana.setup_body()
        body["unlocks"] = body["unlocks"][1:]
        assert self.call("/api/keys/setup", "POST", body, expect=422)["detail"] == "unlocks.recovery"
        body = ana.setup_body()
        body["bundle"]["bundle"]["user"] = "ben"
        assert self.call("/api/keys/setup", "POST", body, expect=422)["detail"] == "bundle.bundle.user"
        body = ana.setup_body()
        body["keyring"]["ct"] = rand(70 * 1024)
        assert self.call("/api/keys/setup", "POST", body, expect=413)["error"] == "too_large"
        body = ana.setup_body()
        assert self.call("/api/keys/setup", "POST", body, device=rand(16), expect=422)["detail"] == "device.record.id"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_accounts").fetchone()[0] == 0
        assert self.db.execute("SELECT COUNT(*) FROM e2e_log").fetchone()[0] == 0

    def test_floats_and_unsafe_numbers_are_refused(self):
        ana = self.person("ana")
        body = ana.setup_body()
        body["bundle"]["bundle"]["created"] = 2**60
        assert self.call("/api/keys/setup", "POST", body, expect=422)["error"] == "malformed"
        body = ana.setup_body()
        body["unlocks"][0]["params"]["created"] = 1.5
        assert self.call("/api/keys/setup", "POST", body, expect=422)["error"] == "malformed"

    def test_pq_half_is_checked_when_turned_on(self):
        from unittest import mock

        ana = self.person("ana")
        body = ana.setup_body()
        body["bundle"]["self"]["pq"] = Gen(1).hsign("bundle", body["bundle"]["bundle"])["pq"]
        with mock.patch.object(verify, "VERIFY_PQ", True):
            assert self.call("/api/keys/setup", "POST", body, expect=422)["error"] == "bad_signature"
            good = ana.setup_body()
            self.call("/api/keys/setup", "POST", good, device=ana.device.id, expect=200)


class Me(KeysHttpTest):
    def test_off(self):
        me = self.call("/api/keys/me", expect=200)
        assert me["state"] == "off" and me["require"] is False and me["devices"] == [] and "keyring" not in me

    def test_on_with_this_device(self):
        ana = self.turn_on("ana")
        me = self.call("/api/keys/me", device=ana.device.id, expect=200)
        assert me["state"] == "on" and me["gen"] == 1 and me["rotateNeeded"] is False
        assert me["keyring"]["v"] == 1 and len(me["bundles"]) == 1 and len(me["unlocks"]) == 2
        assert me["thisDevice"]["id"] == ana.device.id and me["thisDevice"]["state"] == "active"
        assert me["thisDevice"]["wrap"]["kid"] == wire.kid(wire.unb64u(ana.device.enc))
        [device] = me["devices"]
        assert device["this"] is True and device["record"] == ana.device.record and device["cert"]

    def test_a_pending_device_gets_the_sealed_keyring_and_unlocks(self):
        self.turn_on("ana")
        phone = Device("ana", name="Pixel", platform="android")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone.id, expect=200)
        me = self.call("/api/keys/me", device=phone.id, expect=200)
        assert me["thisDevice"] == {"id": phone.id, "state": "pending"}
        assert me["keyring"] and me["unlocks"]

    def test_migrations_are_reported(self):
        self.turn_on("ana")
        self.call("/api/keys/migrations/chat", "PUT", {"state": "running", "progress": {"cursor": "m5"}}, expect=200)
        assert self.call("/api/keys/me")["migrations"] == {"chat": "running"}
        got = self.call("/api/keys/migrations", expect=200)["migrations"]["chat"]
        assert got["state"] == "running" and got["progress"] == {"cursor": "m5"}
        assert self.call("/api/keys/migrations/chat", "PUT", {"state": "later"}, expect=422)["detail"] == "state"
        assert self.call("/api/keys/migrations/chat", "PUT", {"state": "done", "progress": {"x": "y" * 20000}}, expect=413)
        # Someone who is off has no device to sign with; the function itself also refuses.
        assert self.call("/api/keys/migrations/lists", "PUT", {"state": "todo"}, user="ben", expect=401)["error"] == "bad_device_sig"
        from aird.next.keys import migrations
        from aird.next.keys.errors import KeysError

        try:
            migrations.put(self.db, "ben", "lists", {"state": "todo"})
        except KeysError as err:
            assert err.code == "not_on"
        else:
            raise AssertionError("not_on expected")


class Unlocks(KeysHttpTest):
    def test_add_replace_and_remove(self):
        ana = self.turn_on("ana")
        dev = ana.device.id
        passkey = ana.unlock("passkey", rand(32))
        added = self.call("/api/keys/unlocks", "POST", {"unlock": passkey}, device=dev, expect=200)
        assert added["kind"] == "passkey"
        assert len(self.call("/api/keys/me")["unlocks"]) == 3
        self.call(f"/api/keys/unlocks/passkey/{passkey['id']}", "DELETE", device=dev, expect=200)
        # The last method besides the kit stays; the kit always stays.
        assert self.call("/api/keys/unlocks/passphrase/pass", "DELETE", device=dev, expect=409)["error"] == "last_unlock"
        assert self.call("/api/keys/unlocks/recovery/kit", "DELETE", device=dev, expect=409)["error"] == "recovery_required"
        assert self.call("/api/keys/unlocks/passkey/abcd", "DELETE", device=dev, expect=404)
        kinds = [e["kind"] for e in log_of(self.db, "ana")]
        assert kinds[-2:] == ["unlock-set", "unlock-remove"]

    def test_needs_an_active_device(self):
        ana = self.turn_on("ana")
        body = {"unlock": ana.unlock("passkey", rand(32))}
        assert self.call("/api/keys/unlocks", "POST", body, device="", expect=401) == {"error": "bad_device_sig", "detail": "device"}
        phone = Device("ana")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone.id, expect=200)
        assert self.call("/api/keys/unlocks", "POST", body, device=phone.id, expect=403)["detail"] == "device_required"

    def test_bad_unlocks(self):
        ana = self.turn_on("ana")
        bad = ana.unlock("passphrase", "pass")
        bad["id"] = "other"
        assert self.call("/api/keys/unlocks", "POST", {"unlock": bad}, device=ana.device.id, expect=422)["detail"] == "unlock.id"
        bad = ana.unlock("passkey", rand(32))
        bad["wrap"] = wrap_for(rand(1216))
        assert self.call("/api/keys/unlocks", "POST", {"unlock": bad}, device=ana.device.id, expect=422)["error"] == "wrong_key"


class Rotate(KeysHttpTest):
    def rotate_body(self, ana, devices, *, unlocks=None):
        old = ana.current
        new = Gen(old.gen + 1)
        body = {
            "bundle": ana.bundle(new, prev=old),
            "keyring": ana.keyring(),
            "unlocks": [{"kind": k, "id": i, "unlock": ana.unlock(k, i, gen=new)} for k, i in (unlocks or [("recovery", "kit"), ("passphrase", "pass")])],
            "devices": [{"id": d.id, "wrap": wrap_for(d.enc), "cert": new.hsign("device", d.record)} for d in devices],
        }
        return new, body

    def test_rotation_is_atomic_and_complete(self):
        ana = self.turn_on("ana")
        phone = Device("ana", name="Pixel")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone.id, expect=200)
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST",
                  {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc)}, device=ana.device.id, expect=200)
        before = self.db.execute("SELECT COUNT(*) FROM e2e_log").fetchone()[0]
        # Missing the phone and the passphrase: nothing changes.
        _new, body = self.rotate_body(ana, [ana.device], unlocks=[("recovery", "kit")])
        answer = self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=422)
        assert answer["error"] == "incomplete"
        assert answer["missing"] == {"unlocks": ["passphrase/pass"], "devices": [phone.id]}
        assert self.db.execute("SELECT gen FROM e2e_accounts").fetchone()[0] == 1
        assert self.db.execute("SELECT COUNT(*) FROM e2e_log").fetchone()[0] == before
        # A wrong cert on one device also changes nothing.
        new, body = self.rotate_body(ana, [ana.device, phone])
        body["devices"][1]["cert"] = ana.current.hsign("device", phone.record)
        assert self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=422)["error"] == "bad_signature"
        assert self.db.execute("SELECT gen FROM e2e_accounts").fetchone()[0] == 1
        # Complete: generation 2, rotate_needed cleared, log entry rotate.
        self.db.execute("UPDATE e2e_accounts SET rotate_needed = 1")
        self.db.commit()
        new, body = self.rotate_body(ana, [ana.device, phone])
        assert self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=200)["gen"] == 2
        ana.gens.append(new)
        me = self.call("/api/keys/me", device=ana.device.id)
        assert me["gen"] == 2 and me["rotateNeeded"] is False and len(me["bundles"]) == 2
        assert log_of(self.db, "ana")[-1]["kind"] == "rotate" and log_of(self.db, "ana")[-1]["subject"] == "2"
        stored_cert = self.db.execute("SELECT cert_json FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()[0]
        assert __import__("json").loads(stored_cert) == body["devices"][1]["cert"]

    def test_rotation_needs_the_previous_generation_signature(self):
        ana = self.turn_on("ana")
        _new, body = self.rotate_body(ana, [ana.device])
        body["bundle"].pop("prev")
        assert self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=422)["detail"] == "bundle.prev"
        _new, body = self.rotate_body(ana, [ana.device])
        stranger = Gen(1)
        body["bundle"]["prev"] = stranger.hsign("bundle-next", body["bundle"]["bundle"])
        assert self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=422)["error"] == "bad_signature"
        _new, body = self.rotate_body(ana, [ana.device])
        body["bundle"]["bundle"]["gen"] = 3
        assert self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=422)["error"] == "malformed"

    def test_rotation_marks_spaces(self):
        from aird.next import keys

        ana = self.turn_on("ana")
        self.call("/api/keys/spaces/" + "self%3Aana/epochs", "POST",
                  {**ana.epoch("self:ana", 1), "wraps": {"ana": wrap_for(ana.current.enc)}}, device=ana.device.id, expect=200)
        _new, body = self.rotate_body(ana, [ana.device])
        assert self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=200)["spaces"] == 1
        assert keys.space_state(self.db, "self:ana").rotate_needed is True
        assert {"type": "rotate", "space": "self:ana"} in self.world.events("ana")
        assert self.db.execute("SELECT COUNT(*) FROM e2e_wraps WHERE member = 'ana'").fetchone()[0] == 1, \
            "the rotating person keeps their wrap (their keyring keeps old generations)"

    def test_needs_an_active_device(self):
        ana = self.turn_on("ana")
        _new, body = self.rotate_body(ana, [ana.device])
        assert self.call("/api/keys/rotate", "POST", body, device="", expect=401)["error"] == "bad_device_sig"
        phone = Device("ana")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=200)
        assert self.call("/api/keys/rotate", "POST", body, device=phone, expect=403)["detail"] == "device_required"


class Reset(KeysHttpTest):
    def test_reset_starts_over(self):
        ana = self.turn_on("ana")
        old_device = ana.device
        old_session = self.session_for("ana")
        self.call("/api/keys/spaces/self%3Aana/epochs", "POST",
                  {**ana.epoch("self:ana", 1), "wraps": {"ana": wrap_for(ana.current.enc)}}, device=ana.device.id, expect=200)
        fresh = type(ana)("ana")
        self.people["ana"] = fresh
        body = {"confirm": "RESET", **fresh.setup_body()}
        new_session = self.session_for("ana", "new")
        assert self.call("/api/keys/reset", "POST", {**body, "confirm": "yes"}, session=new_session, expect=422)["detail"] == "confirm"
        assert self.call("/api/keys/reset", "POST", body, device=fresh.device.id, session=new_session, expect=200)["gen"] == 1
        entries = log_of(self.db, "ana")
        assert keylog.check_chain(entries), "the chain goes on through a reset"
        assert [e["kind"] for e in entries][-4:] == ["reset", "unlock-set", "unlock-set", "device-add"]
        old = self.db.execute("SELECT state FROM e2e_devices WHERE device_id = ?", (old_device.id,)).fetchone()[0]
        assert old == "removed"
        alive = {r[0] for r in self.db.execute("SELECT id FROM user_sessions WHERE username = 'ana'")}
        assert old_session not in alive and new_session in alive
        assert self.db.execute("SELECT COUNT(*) FROM e2e_wraps WHERE member = 'ana'").fetchone()[0] == 0
        assert self.db.execute("SELECT COUNT(*) FROM e2e_grants WHERE member = 'ana'").fetchone()[0] == 1
        me = self.call("/api/keys/me", device=fresh.device.id)
        assert [b["bundle"] for b in me["bundles"]] == [fresh.bundle()["bundle"]] and me["thisDevice"]["state"] == "active"
        assert self.call("/api/keys/me", device=old_device.id, expect=401)["error"] == "device_removed"

    def test_reset_when_off(self):
        ana = self.person("ana")
        body = {"confirm": "RESET", **ana.setup_body()}
        assert self.call("/api/keys/reset", "POST", body, session=self.session_for("ana"), expect=409)["error"] == "not_on"

    def age_session(self, session: str, minutes: float) -> None:
        from datetime import datetime, timedelta, timezone

        when = (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")
        self.db.execute("UPDATE user_sessions SET created_at = ? WHERE id = ?", (when, session))
        self.db.commit()

    def reset_body(self):
        fresh = type(self.person("ana"))("ana")
        fresh.devices[0].name = "Pixel 9"
        self.people["ana"] = fresh
        return fresh, {"confirm": "RESET", **fresh.setup_body()}

    def test_needs_a_fresh_sign_in(self):
        self.turn_on("ana")
        before = self.db.execute("SELECT COUNT(*) FROM e2e_log").fetchone()[0]
        self.world.mails.clear()
        _fresh, body = self.reset_body()
        old = self.session_for("ana", "old")
        self.age_session(old, 11)
        assert self.call("/api/keys/reset", "POST", body, expect=403) == {"error": "fresh_sign_in"}, "no session"
        assert self.call("/api/keys/reset", "POST", body, session=old, expect=403) == {"error": "fresh_sign_in"}
        theirs = self.session_for("ben", "x")
        assert self.call("/api/keys/reset", "POST", body, session=theirs, expect=403)["error"] == "fresh_sign_in", "someone else's"
        assert self.call("/api/keys/reset", "POST", {**body, "confirm": "no"}, session=old, expect=403)["error"] == "fresh_sign_in", \
            "checked right after the device signature, before the rest of the body"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_log").fetchone()[0] == before, "nothing changed"
        assert self.db.execute("SELECT gen FROM e2e_accounts").fetchone()[0] == 1
        assert self.world.mails == [] and self.world.notes == []
        recent = self.session_for("ana", "recent")
        self.age_session(recent, 9)
        assert self.call("/api/keys/reset", "POST", body, session=recent, expect=200)["gen"] == 1

    def test_tells_the_person(self):
        self.turn_on("ana")
        self.world.mails.clear()
        fresh, body = self.reset_body()
        self.call("/api/keys/reset", "POST", body, session=self.session_for("ana", "now"), expect=200)
        [mail] = self.world.mails
        assert mail["to"] == "ana.backup@example.test"
        assert mail["subject"] == "Your end-to-end encryption was reset"
        assert "Device: Pixel 9" in mail["body"] and " UTC" in mail["body"]
        [note] = self.world.notes
        assert note["username"] == "ana" and note["kind"] == "keys.reset" and note["push"] is True
        assert note["title"] == "Your end-to-end encryption was reset" and "Pixel 9" in note["body"]
        assert note["url"] == "/profile/security"
        from aird.next.notifications import store

        assert store.GROUP_OF["keys.reset"] == "security"

    def test_time_text(self):
        from aird.next.keys import alerts

        assert alerts.when_text(1797776400000) == "20 December 2026, 14:20 UTC"


class KitEmail(KeysHttpTest):
    def setUp(self):
        super().setUp()
        self.turn_on("ana")  # the kit email comes after setup, from the new device
        self.world.mails.clear()

    def test_needs_a_device(self):
        assert self.call("/api/keys/kit-email", "POST", {"blob": "x"}, device="", expect=401)["error"] == "bad_device_sig"
        assert self.call("/api/keys/kit-email", "POST", {"blob": "x"}, user="ben", expect=401)["error"] == "bad_device_sig"
        assert self.world.mails == []

    def test_sent_to_the_recovery_address_masked(self):
        answer = self.call("/api/keys/kit-email", "POST", {"blob": "LOCKED-KIT-abc"}, expect=200)
        assert answer == {"sentTo": "a***@example.test"}
        [mail] = self.world.mails
        assert mail["to"] == "ana.backup@example.test" and "LOCKED-KIT-abc" in mail["body"]

    def test_no_address_and_failures(self):
        self.world.recovery.pop("ana")
        assert self.call("/api/keys/kit-email", "POST", {"blob": "x"}, expect=409)["error"] == "no_address"
        self.world.recovery["ana"] = "ana.backup@example.test"
        self.world.mail_ok = False
        assert self.call("/api/keys/kit-email", "POST", {"blob": "x"}, expect=503)["error"] == "not_sent"
        assert self.call("/api/keys/kit-email", "POST", {"blob": ""}, expect=422)["detail"] == "blob"
        assert self.call("/api/keys/kit-email", "POST", {"blob": "x" * (65 * 1024)}, expect=413)

    def test_rate_limited(self):
        for _ in range(5):
            self.call("/api/keys/kit-email", "POST", {"blob": "x"}, expect=200)
        answer = self.raw("/api/keys/kit-email", "POST", {"blob": "x"})
        assert answer.code == 429 and answer.headers.get("Retry-After")


class People(KeysHttpTest):
    def test_keys_of_others_with_etag(self):
        ana = self.turn_on("ana")
        data = self.call("/api/keys/people?u=ana&u=ben&u=ana", user="cleo", expect=200)
        found = {p["user"]: p for p in data["people"]}
        assert found["ben"] == {"user": "ben", "state": "off"}
        assert [b["bundle"] for b in found["ana"]["bundles"]] == [ana.bundle()["bundle"]]  # ML-DSA signatures are randomised
        [device] = found["ana"]["devices"]
        assert device["record"] == ana.device.record and device["cert"]["ed"] == ana.cert(ana.device)["ed"]
        assert keylog.check_chain(found["ana"]["log"]) and len(found["ana"]["log"]) == 4
        first = self.raw("/api/keys/people?u=ana", user="cleo")
        tag = first.headers["ETag"]
        again = self.raw("/api/keys/people?u=ana", user="cleo", headers={"If-None-Match": tag})
        assert again.code == 304

    def test_limits(self):
        self.call("/api/keys/people", expect=422)
        many = "&".join(f"u=p{i}" for i in range(101))
        self.call(f"/api/keys/people?{many}", expect=422)

    def test_pending_devices_are_not_shown_to_others(self):
        self.turn_on("ana")
        phone = Device("ana")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone.id, expect=200)
        [ana] = self.call("/api/keys/people?u=ana", user="ben")["people"]
        assert len(ana["devices"]) == 1


def test_copy_of_bodies_is_independent():
    # Guard for the helpers above: bodies are fresh objects each time.
    from tests.next.keys.support import Person

    ana = Person("ana")
    body = ana.setup_body()
    clone = copy.deepcopy(body)
    clone["bundle"]["bundle"]["enc"] = "x"
    assert body["bundle"]["bundle"]["enc"] != "x"


class UnlockSignatures(KeysHttpTest):
    """Every unlock carries sig = hsign(gen keys, "unlock", {v, user, kind, id, params, pub})."""

    def test_setup_checks_them_against_the_new_bundle(self):
        ana = self.person("ana")
        body = ana.setup_body()
        body["unlocks"][1]["sig"] = Gen(1).hsign("unlock", {"v": 1})
        assert self.call("/api/keys/setup", "POST", body, expect=422) == {"error": "bad_signature", "detail": "unlocks.1.sig"}
        body = ana.setup_body()
        other = dict(body["unlocks"][0], params={"created": 1})  # params changed after signing
        body["unlocks"][0] = other
        assert self.call("/api/keys/setup", "POST", body, expect=422)["detail"] == "unlocks.0.sig"
        body = ana.setup_body()
        ben = type(ana)("ben")
        ben.gens = ana.gens  # the same keys, but signed for another user
        body["unlocks"][0] = ben.unlock("recovery", "kit")
        body["unlocks"][0]["pub"] = ana.unlock_pubs[("recovery", "kit")]
        body["unlocks"][0]["wrap"] = wrap_for(body["unlocks"][0]["pub"])
        assert self.call("/api/keys/setup", "POST", body, expect=422)["detail"] == "unlocks.0.sig"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_accounts").fetchone()[0] == 0
        good = ana.setup_body()
        self.call("/api/keys/setup", "POST", good, expect=200)
        # Stored and served back unchanged, and committed to by the log.
        me = self.call("/api/keys/me", device=ana.device)
        served = {(u["kind"], u["id"]): u for u in me["unlocks"]}
        for sent in good["unlocks"]:
            assert served[(sent["kind"], sent["id"])] == sent
        entry = next(e for e in log_of(self.db, "ana") if e["subject"] == "recovery/kit")
        public = {k: v for k, v in good["unlocks"][0].items() if k != "wrap"}
        assert "sig" in public and entry["body"] == wire.digest(public)

    def test_missing_sig(self):
        ana = self.person("ana")
        body = ana.setup_body()
        body["unlocks"][0].pop("sig")
        assert self.call("/api/keys/setup", "POST", body, expect=422) == {"error": "malformed", "detail": "unlocks.0.sig"}

    def test_adding_one_needs_the_current_generation(self):
        ana = self.turn_on("ana")
        passkey = ana.unlock("passkey", rand(32), gen=Gen(1))
        assert self.call("/api/keys/unlocks", "POST", {"unlock": passkey}, expect=422)["error"] == "bad_signature"
        # After a rotation, the old generation's signature is no longer enough for a new method.
        old = ana.current
        new = Gen(2)
        body = {
            "bundle": ana.bundle(new, prev=old), "keyring": ana.keyring(),
            "unlocks": [{"kind": k, "id": i, "unlock": ana.unlock(k, i, gen=new)} for k, i in (("recovery", "kit"), ("passphrase", "pass"))],
            "devices": [{"id": ana.device.id, "wrap": wrap_for(ana.device.enc), "cert": new.hsign("device", ana.device.record)}],
        }
        self.call("/api/keys/rotate", "POST", body, expect=200)
        ana.gens.append(new)
        stale = ana.unlock("passkey", rand(32), gen=old)
        assert self.call("/api/keys/unlocks", "POST", {"unlock": stale}, expect=422)["detail"] == "unlock.sig"
        fresh = ana.unlock("passkey", rand(32))
        self.call("/api/keys/unlocks", "POST", {"unlock": fresh}, expect=200)
        assert any(u.get("sig") == fresh["sig"] for u in self.call("/api/keys/me")["unlocks"])

    def test_rotation_takes_new_signatures_or_unchanged_ones(self):
        ana = self.turn_on("ana")
        me = self.call("/api/keys/me", device=ana.device)
        stored = {(u["kind"], u["id"]): u for u in me["unlocks"]}
        old, new = ana.current, Gen(2)

        def body(unlocks):
            return {
                "bundle": ana.bundle(new, prev=old), "keyring": ana.keyring(), "unlocks": unlocks,
                "devices": [{"id": ana.device.id, "wrap": wrap_for(ana.device.enc), "cert": new.hsign("device", ana.device.record)}],
            }

        carried = [{"kind": k, "id": i, "unlock": {**u, "wrap": wrap_for(u["pub"])}} for (k, i), u in stored.items()]
        # A changed method signed only by the old generation is refused...
        changed = [dict(carried[0], unlock=ana.unlock(carried[0]["kind"], carried[0]["id"], gen=old)), carried[1]]
        answer = self.call("/api/keys/rotate", "POST", body(changed), expect=422)
        assert answer["error"] == "bad_signature" and answer["detail"].endswith(".unlock.sig")
        # ...and so is one signed by a stranger.
        stranger = Gen(2)
        forged = [dict(carried[0], unlock=ana.unlock(carried[0]["kind"], carried[0]["id"], gen=stranger)), carried[1]]
        assert self.call("/api/keys/rotate", "POST", body(forged), expect=422)["error"] == "bad_signature"
        assert self.db.execute("SELECT gen FROM e2e_accounts").fetchone()[0] == 1
        # Carried over unchanged (only the wrap is new): fine, and the sig is kept as it was.
        assert self.call("/api/keys/rotate", "POST", body(carried), expect=200)["gen"] == 2
        after = {(u["kind"], u["id"]): u for u in self.call("/api/keys/me")["unlocks"]}
        for key, item in stored.items():
            assert after[key]["sig"] == item["sig"] and after[key]["wrap"] != item["wrap"]

    def test_reset_checks_them_against_the_new_bundle(self):
        ana = self.turn_on("ana")
        fresh = type(ana)("ana")
        body = {"confirm": "RESET", **fresh.setup_body()}
        body["unlocks"][0] = {**fresh.unlock("recovery", "kit", gen=ana.current)}
        session = self.session_for("ana", "r")
        assert self.call("/api/keys/reset", "POST", body, device=fresh.device, session=session, expect=422)["detail"] == "unlocks.0.sig"


class MeDevices(KeysHttpTest):
    def test_record_and_cert_for_pending_and_active_devices(self):
        ana = self.turn_on("ana")
        phone = Device("ana", name="Pixel")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=200)
        found = {d["id"]: d for d in self.call("/api/keys/me", device=ana.device)["devices"]}
        assert found[ana.device.id]["record"] == ana.device.record and found[ana.device.id]["cert"]["ed"]
        assert found[phone.id]["state"] == "pending" and found[phone.id]["record"] == phone.record
        assert "cert" in found[phone.id] and found[phone.id]["cert"] is None
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc)}, expect=200)
        found = {d["id"]: d for d in self.call("/api/keys/me")["devices"]}
        assert found[phone.id]["record"] == phone.record and found[phone.id]["cert"]["ed"] == ana.cert(phone)["ed"]


class LongLog(KeysHttpTest):
    """More than 2000 entries: pages oldest first, with logNext, through /people and /log/<user>."""

    def test_4500_entries_verify_from_the_start(self):
        from aird.next.keys.schema import write

        self.turn_on("ana")
        self.turn_on("ben")  # interleaved seqs from someone else must not matter
        with write(self.db) as rows:
            for i in range(4500):
                keylog.append(rows, "ana", "unlock-set", f"passkey/{i}", {"i": i})
                if i % 1000 == 0:
                    keylog.append(rows, "ben", "unlock-set", f"passkey/{i}", {"i": i})
        total = len(keylog.entries(ready(self.db), "ana", limit=10_000))
        assert total == 4504  # setup's 4 + 4500
        [first] = self.call("/api/keys/people?u=ana", user="cleo", expect=200)["people"]
        log = first["log"]
        assert len(log) == 2000 and log[0]["kind"] == "account" and log[0]["prev"] == ""
        assert [e["seq"] for e in log] == sorted(e["seq"] for e in log)
        assert first["logNext"] == log[-1]["seq"]
        pages = [log]
        after = first["logNext"]
        while after is not None:
            page = self.call(f"/api/keys/log/ana?after={after}", user="cleo", expect=200)
            assert page["user"] == "ana" and len(page["log"]) <= 2000
            pages.append(page["log"])
            after = page["logNext"]
        assert [len(p) for p in pages] == [2000, 2000, 504]
        whole = [e for p in pages for e in p]
        assert len(whole) == 4504 and all(e["user"] == "ana" for e in whole)
        assert keylog.check_chain(whole), "the whole chain verifies from generation 1"
        # The last page says it is the newest.
        assert self.call(f"/api/keys/log/ana?after={pages[1][-1]['seq']}", user="cleo")["logNext"] is None

    def test_a_pinned_head_fetches_only_what_is_new(self):
        from aird.next.keys.schema import write

        self.turn_on("ana")
        head = keylog.entries(ready(self.db), "ana")[-1]
        with write(self.db) as rows:
            for i in range(3):
                keylog.append(rows, "ana", "unlock-set", f"passkey/{i}", {"i": i})
        [person] = self.call(f"/api/keys/people?u=ana&after_ana={head['seq']}", user="ben")["people"]
        assert [e["subject"] for e in person["log"]] == ["passkey/0", "passkey/1", "passkey/2"]
        assert person["log"][0]["prev"] == head["hash"] and person["logNext"] is None
        assert keylog.check_chain([head, *person["log"]][1:]) is False, "a page alone starts mid-chain"
        newest = self.call(f"/api/keys/log/ana?after={person['log'][-1]['seq']}", user="ben")
        assert newest == {"user": "ana", "log": [], "logNext": None}

    def test_bad_after(self):
        self.turn_on("ana")
        assert self.call("/api/keys/log/ana?after=x", expect=422)["detail"] == "after"
        assert self.call("/api/keys/people?u=ana&after_ana=-1", expect=422)["detail"] == "after_ana"
        assert self.call("/api/keys/log/nobody", expect=200) == {"user": "nobody", "log": [], "logNext": None}
