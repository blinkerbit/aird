"""Device-signed requests (docs/e2ee-format.md §3.0): header checks, replay, pending devices, the vector."""

from __future__ import annotations

import time

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from aird.next.keys import reqsig, wire
from tests.next.keys.support import Device, KeysHttpTest, rand, space_path, wrap_for

APPROVE = "/api/keys/devices/AAAAAAAAAAAAAAAAAAAAAA/approve"
VECTOR_BODY = b'{"via":"passphrase"}'
VECTOR_TS = 1766188800000


def test_message_vector():
    # Shared with the web library: L("req|METHOD|pathAndQuery|ts|b64u(SHA-256(body))"), no separator byte.
    assert reqsig.message("POST", APPROVE, str(VECTOR_TS), VECTOR_BODY) == (
        b"aird-e2ee/v1/req|POST|/api/keys/devices/AAAAAAAAAAAAAAAAAAAAAA/approve|1766188800000|"
        b"1gMSDUppd-DSaAMDS0KtFirDYOb9aHVBiX9IESfhvIE"
    )
    assert reqsig.message("DELETE", "/x", "5", b"").endswith(b"|5|" + wire.b64u(wire.sha256(b"")).encode())
    key = Ed25519PrivateKey.from_private_bytes(b"\x01" * 32)
    assert reqsig.header_value(key, "POST", APPROVE, VECTOR_BODY, ts=VECTOR_TS) == (
        "1766188800000._G1hOhgtbcbBYqsVepBmaSuRNYXSV_o0wr4E3p-DlxouB9PyMGHYw-AyYdFLL_TNKuYAw499MgphPiIe2dx4Bw"
    )


def test_check_directly():
    key = Ed25519PrivateKey.from_private_bytes(b"\x01" * 32)
    public = wire.b64u(key.public_key().public_bytes_raw())
    header = reqsig.header_value(key, "POST", APPROVE, VECTOR_BODY, ts=VECTOR_TS)
    reqsig.REPLAYS.clear()
    args = {"method": "POST", "path_and_query": APPROVE, "body": VECTOR_BODY, "device_id": "d", "ed_pk": public}
    reqsig.check(header=header, now_ms=VECTOR_TS + reqsig.SKEW_MS, **args)
    for header_in, now, detail in (
        (header, VECTOR_TS, "replay"),
        (header, VECTOR_TS + reqsig.SKEW_MS + 1, "stale"),
        (header, VECTOR_TS - reqsig.SKEW_MS - 1, "stale"),
        ("", VECTOR_TS, "missing"),
        ("1766188800000", VECTOR_TS, "missing"),
        ("abc." + "A" * 86, VECTOR_TS, "missing"),
        (header[:-2] + "AA", VECTOR_TS, "signature"),
    ):
        try:
            reqsig.check(header=header_in, now_ms=now, **args)
        except reqsig.KeysError as err:
            assert (err.status_code, err.code, err.detail) == (401, "bad_device_sig", detail), (header_in, err.detail)
        else:
            raise AssertionError(f"expected {detail}")
    reqsig.REPLAYS.clear()


def test_replay_cache_forgets_after_ten_minutes():
    cache = reqsig.ReplayCache()
    assert cache.first_time("d", "s", now=0) is True
    assert cache.first_time("d", "s", now=599) is False
    assert cache.first_time("e", "s", now=1) is True, "keyed by device too"
    assert cache.first_time("d", "s", now=601) is True


class Signed(KeysHttpTest):
    def setUp(self):
        super().setUp()
        self.ana = self.turn_on("ana")
        self.laptop = self.ana.device
        self.path = f"/api/keys/devices/{self.laptop.id}"

    def rename(self, **kw):
        return self.call(self.path, "PATCH", {"name": "Work laptop"}, **kw)

    def test_a_valid_signature(self):
        assert self.rename(expect=200) == {"ok": True}
        # Reads, admin routes and guest routes need none.
        self.call("/api/keys/me", device=self.laptop.id, expect=200)
        self.call("/api/admin/keys/settings", "PUT", {"require": True}, user="dee", headers={"X-Test-Role": "admin"}, expect=200)

    def test_a_wrong_key(self):
        stranger = Device("ana")
        assert self.rename(signer=stranger, expect=401) == {"error": "bad_device_sig", "detail": "signature"}
        # Another of ana's own devices can't sign as the laptop either.
        phone = Device("ana")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=200)
        assert self.rename(signer=phone, expect=401)["detail"] == "signature"

    def test_an_old_or_future_timestamp(self):
        now = int(time.time() * 1000)
        assert self.rename(ts=now - 6 * 60 * 1000, expect=401)["detail"] == "stale"
        assert self.rename(ts=now + 6 * 60 * 1000, expect=401)["detail"] == "stale"
        assert self.rename(ts=now - 4 * 60 * 1000, expect=200)

    def test_a_replay(self):
        body = b'{"name":"Work laptop"}'
        header = self.laptop.sign("PATCH", self.path, body)
        sent = {reqsig.HEADER: header}
        assert self.call(self.path, "PATCH", body, headers=sent, expect=200)
        assert self.call(self.path, "PATCH", body, headers=sent, expect=401)["detail"] == "replay"

    def test_a_changed_body_path_or_method(self):
        header = self.laptop.sign("PATCH", self.path, b'{"name":"Work laptop"}')
        assert self.call(self.path, "PATCH", b'{"name":"Stolen"}', headers={reqsig.HEADER: header}, expect=401)["detail"] == "signature"
        header = self.laptop.sign("PATCH", self.path, b'{"name":"x"}')
        assert self.call(self.path + "?a=1", "PATCH", b'{"name":"x"}', headers={reqsig.HEADER: header}, expect=401)["detail"] == "signature"
        header = self.laptop.sign("DELETE", self.path, b"")
        assert self.call(self.path, "PATCH", b"", headers={reqsig.HEADER: header}, expect=401)["detail"] == "signature"
        [device] = self.call("/api/keys/devices")
        assert device["name"] == "Firefox on Linux", "nothing changed"
        # The same bytes, signed right, go through.
        header = self.laptop.sign("PATCH", self.path + "?a=1", b'{"name":"x"}')
        assert self.call(self.path + "?a=1", "PATCH", b'{"name":"x"}', headers={reqsig.HEADER: header}, expect=200)
        assert self.call("/api/keys/devices")[0]["name"] == "x"

    def test_missing_or_unknown(self):
        assert self.rename(sign=False, expect=401)["detail"] == "missing"
        assert self.rename(device="", expect=401)["detail"] == "device"
        assert self.rename(headers={reqsig.HEADER: "12.abc"}, expect=401)["detail"] == "missing"
        ghost = Device("ana")
        assert self.rename(device=ghost, expect=401)["detail"] == "unknown_device"

    def test_space_ids_are_signed_as_sent(self):
        body = {**self.ana.epoch("self:ana", 1), "wraps": {"ana": wrap_for(self.ana.current.enc)}}
        path = space_path("self:ana", "/epochs")
        assert "%3A" in path
        self.call(path, "POST", body, device=self.laptop, expect=200)


class Pending(KeysHttpTest):
    """A pending device may sign only for its own record, its own self-approve and reset."""

    def setUp(self):
        super().setUp()
        self.ana = self.turn_on("ana")
        self.phone = Device("ana", name="Pixel")
        self.call("/api/keys/devices", "POST", {"record": self.phone.record}, device=self.phone, expect=200)

    def test_other_routes_are_refused(self):
        phone = self.phone
        other = Device("ana", name="Tablet")
        self.call("/api/keys/devices", "POST", {"record": other.record}, device=other, expect=200)
        attempts = [
            (f"/api/keys/devices/{phone.id}", "PATCH", {"name": "Mine now"}),
            (f"/api/keys/devices/{self.ana.device.id}", "DELETE", None),
            (f"/api/keys/devices/{other.id}/approve", "POST", {"cert": self.ana.cert(other), "wrap": wrap_for(other.enc)}),
            ("/api/keys/unlocks", "POST", {"unlock": self.ana.unlock("passkey", rand(32))}),
            ("/api/keys/unlocks/passphrase/pass", "DELETE", None),
            ("/api/keys/rotate", "POST", {}),
            ("/api/keys/kit-email", "POST", {"blob": "x"}),
            ("/api/keys/migrations/chat", "PUT", {"state": "done"}),
            (space_path("self:ana", "/epochs"), "POST", {}),
            (space_path("self:ana", "/wraps"), "POST", {"epoch": 1, "wraps": {}}),
            ("/api/keys/spaces/batch", "POST", {"spaces": ["self:ana"]}),
            ("/api/keys/vault/ana/root", "PUT", {"baseRev": 0, "manifest": {"v": 1, "iv": rand(12), "ct": rand(40)}}),
            ("/api/keys/vault-shares", "POST", {"folderId": "root", "objects": "*"}),
        ]
        for path, method, body in attempts:
            answer = self.call(path, method, body, device=phone)
            assert answer == {"error": "forbidden", "detail": "device_required"}, (path, method, answer)
        assert self.db.execute("SELECT name FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()[0] == "Pixel"
        assert self.db.execute("SELECT state FROM e2e_devices WHERE device_id = ?", (self.ana.device.id,)).fetchone()[0] == "active"
        assert self.db.execute("SELECT state FROM e2e_devices WHERE device_id = ?", (other.id,)).fetchone()[0] == "pending"
        assert self.world.mails == [m for m in self.world.mails if "Encryption is on" in m["subject"]]

    def test_its_own_record_self_approve_and_reset_are_allowed(self):
        phone = self.phone
        self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, expect=200)
        body = {"cert": self.ana.cert(phone), "wrap": wrap_for(phone.enc), "via": "kit"}
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, device=phone, expect=200)
        assert self.call(f"/api/keys/devices/{phone.id}", "PATCH", {"name": "Pixel 9"}, device=phone, expect=200)

    def test_reset_from_a_pending_device(self):
        fresh = type(self.ana)("ana")
        fresh.devices = [self.phone]
        body = {"confirm": "RESET", **fresh.setup_body()}
        assert self.call("/api/keys/reset", "POST", body, device=self.phone, session=self.session_for("ana", "r"), expect=200)["gen"] == 1
        assert self.db.execute("SELECT state FROM e2e_devices WHERE device_id = ?", (self.phone.id,)).fetchone()[0] == "active"


class BodyRecords(KeysHttpTest):
    """Setup, reset and new devices are checked against the record in the body."""

    def test_setup(self):
        ana = self.person("ana")
        body = ana.setup_body()
        impostor = Device("ana")
        answer = self.call("/api/keys/setup", "POST", body, device=ana.device, signer=impostor, expect=401)
        assert answer == {"error": "bad_device_sig", "detail": "signature"}
        assert self.call("/api/keys/setup", "POST", body, device=impostor, expect=422)["detail"] == "device.record.id"
        bad = ana.setup_body()
        bad["device"]["record"]["ed"] = "short"
        assert self.call("/api/keys/setup", "POST", bad, device=ana.device, expect=422)["detail"] == "device.record.ed"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_accounts").fetchone()[0] == 0
        self.call("/api/keys/setup", "POST", body, device=ana.device, expect=200)

    def test_new_device(self):
        self.turn_on("ana")
        phone = Device("ana")
        assert self.call("/api/keys/devices", "POST", {"record": phone.record}, device=phone, signer=Device("ana"),
                         expect=401)["detail"] == "signature"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()[0] == 0

    def test_reset_is_signed_by_the_new_device(self):
        ana = self.turn_on("ana")
        fresh = type(ana)("ana")
        body = {"confirm": "RESET", **fresh.setup_body()}
        session = self.session_for("ana", "r")
        assert self.call("/api/keys/reset", "POST", body, device=fresh.device, signer=ana.device, session=session,
                         expect=401)["detail"] == "signature"
        assert self.call("/api/keys/reset", "POST", body, device=fresh.device, session=session, expect=200)["gen"] == 1
