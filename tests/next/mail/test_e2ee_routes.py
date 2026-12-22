"""/api/mail/e2ee: "Encrypt my stored mail" end to end against a fake Stalwart.

The real :class:`aird.mail.stalwart.Stalwart` client is used with its ``call``
answered by :class:`FakeAdmin`, so the JMAP each route sends is what goes to a
real server. Nothing here talks to a network or reads mail.env.
"""

from __future__ import annotations

import copy
from typing import Any
from unittest import mock

import tornado.web

from aird.mail.stalwart import Stalwart
from aird.next.mail.e2ee import checks, store
from tests.next.keys.support import KeysHttpTest, _TestAuth

ARMOR = "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nxjMEZ{n}\n-----END PGP PUBLIC KEY BLOCK-----\n"
FP_A = "a" * 64
FP_B = "b" * 40
SEALED = "e2e1.1." + "A" * 16 + "." + "B" * 40
DISABLED = {"@type": "Disabled"}


class FakeAdmin:
    """The admin JMAP calls Stalwart answers, with what they change kept in memory."""

    def __init__(self) -> None:
        self.accounts: dict[str, dict[str, Any]] = {"st-ana": {"encryptionAtRest": dict(DISABLED)},
                                                    "st-ben": {"encryptionAtRest": dict(DISABLED)}}
        self.keys: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.refuse_key = ""
        self.read_fp = ""
        self._next = 0

    def call(self, method: str, args: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((method, copy.deepcopy(args)))
        if method == "x:PublicKey/set" and "create" in args:
            account = args["accountId"]
            assert account in self.accounts
            if self.refuse_key:
                return {"notCreated": {"k1": {"type": "invalidProperties", "description": self.refuse_key}}}
            self._next += 1
            key_id = f"pk{self._next}"
            text = args["create"]["k1"]["key"]
            assert "PRIVATE" not in text
            self.keys[key_id] = {"account": account, "key": text, "fp": self.read_fp}
            return {"created": {"k1": {"id": key_id}}}
        if method == "x:PublicKey/set" and "destroy" in args:
            for key_id in args["destroy"]:
                self.keys.pop(key_id, None)
            return {"destroyed": list(args["destroy"])}
        if method == "x:PublicKey/get":
            out = []
            for key_id in args["ids"]:
                found = self.keys.get(key_id)
                if found and found["account"] == args["accountId"]:
                    fps = {found["fp"]: True} if found["fp"] else {}
                    out.append({"id": key_id, "keyType": "openPgp", "fingerprints": fps, "warnings": {},
                                "capabilities": {"aead": True}})
            return {"list": out}
        if method == "x:Account/set":
            (account, change), = args["update"].items()
            body = change["encryptionAtRest"]
            if body["@type"] == "Enabled":
                assert body["publicKey"] in self.keys, "the key must exist first"
                assert body["headerProtection"] != "baseline"
            self.accounts[account]["encryptionAtRest"] = copy.deepcopy(body)
            return {"updated": {account: None}}
        raise AssertionError(f"unexpected admin call {method}")

    def methods(self) -> list[str]:
        return [name for name, _ in self.calls]


class MailE2EETest(KeysHttpTest):
    def setUp(self):
        super().setUp()
        store.forget_ready()
        self.admin = FakeAdmin()
        client = Stalwart("http://stalwart.invalid", "fake-token")
        client.call = self.admin.call  # type: ignore[method-assign]
        self.client = client
        patcher = mock.patch("aird.next.mail.creds._admin_client", lambda: self.client)
        patcher.start()
        self.addCleanup(patcher.stop)
        from aird.mail.schema import ensure_mail_schema

        ensure_mail_schema(self.db)
        for name in ("ana", "ben", "cy"):
            self.db.execute(
                "INSERT INTO mailboxes (username, address, stalwart_id, service_secret, quota_bytes, created_at) "
                "VALUES (?, ?, ?, 'sealed-secret', 1, '2026-12-20')",
                (name, f"{name.capitalize()}@example.net", f"st-{name}"),
            )
        self.db.commit()

    def get_app(self):
        from aird.next.keys import routes as keys_routes
        from aird.next.mail.e2ee import routes as mail_routes

        table = [(pattern, type(h.__name__, (_TestAuth, h), {})) for pattern, h in [*keys_routes(), *mail_routes()]]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db,
                                       login_url="/login")

    # -- helpers

    def key_body(self, user: str = "ana", fp: str = FP_A, n: int = 1, *, gen=None, **change: Any) -> dict[str, Any]:
        who = self.person(user)
        public = ARMOR.format(n=n)
        record = {"v": 1, "user": user, "address": f"{user}@example.net", "fp": fp, "keyHash": checks.key_hash(public),
                  "gen": (gen or who.current).gen, "at": 1_766_000_000_000}
        record.update(change.pop("record", {}))
        body = {"fp": fp, "algo": "curve25519-v6", "publicKey": public, "sealed": SEALED,
                "attest": {"record": record, "sig": (gen or who.current).hsign("mail-pgp", record)}}
        body.update(change)
        return body

    def switch_on(self, user: str = "ana", fp: str = FP_A, **extra: Any) -> Any:
        self.call("/api/mail/e2ee/keys", "POST", self.key_body(user, fp), user=user, expect=200)
        self.admin.read_fp = fp.upper()
        return self.call("/api/mail/e2ee/on", "POST", {"fp": fp, "confirm": "ENCRYPT", **extra}, user=user, expect=200)


class TestFlagOff(MailE2EETest):
    def test_every_route_is_404_and_stalwart_is_untouched(self):
        self.turn_on("ana")
        self.world.flags_on.discard("e2ee")
        for path, method, body in (
            ("/api/mail/e2ee", "GET", None),
            ("/api/mail/e2ee/keys", "POST", self.key_body()),
            ("/api/mail/e2ee/on", "POST", {"fp": FP_A, "confirm": "ENCRYPT"}),
            ("/api/mail/e2ee/off", "POST", {}),
            ("/api/mail/e2ee/existing", "POST", {"want": True}),
            ("/api/mail/e2ee/lookup?a=ben@example.net", "GET", None),
        ):
            answer = self.call(path, method, body, expect=404)
            assert answer["error"] == "disabled", (path, answer)
        assert self.admin.calls == []
        assert self.admin.accounts["st-ana"]["encryptionAtRest"] == DISABLED

    def test_pushes_keep_the_preview(self):
        from aird.next.mail.e2ee import push

        email = {"attachments": [{"type": "application/pgp-encrypted"}, {"type": "application/octet-stream"}]}
        with mock.patch("aird.next.flags.enabled", lambda name: False):
            assert push.preview_for(email, "Hello") == "Hello"


class TestSwitch(MailE2EETest):
    def test_state_before_anything(self):
        answer = self.call("/api/mail/e2ee", expect=200)
        assert answer["state"] == "off" and answer["ready"] is False and answer["mailbox"] is True
        assert answer["address"] == "Ana@example.net" and answer["keys"] == [] and answer["shared"] == "not_supported"
        assert answer["available"] is True

    def test_a_key_needs_encryption_on_first(self):
        self.person("ana")
        answer = self.call("/api/mail/e2ee/keys", "POST", self.key_body(), expect=401)
        assert answer["error"] == "bad_device_sig"
        self.turn_on("ana")
        self.call("/api/mail/e2ee/keys", "POST", self.key_body(), expect=200)

    def test_turn_on_registers_the_key_and_sets_at_rest(self):
        self.turn_on("ana")
        answer = self.switch_on(existing=True)
        assert answer["state"] == "on" and answer["fp"] == FP_A and answer["existing"] is True
        assert answer["keyType"] == "openPgp"
        assert [k["fp"] for k in answer["keys"]] == [FP_A] and answer["keys"][0]["sealed"] == SEALED
        assert answer["keys"][0]["used"] is True
        assert self.admin.methods() == ["x:PublicKey/set", "x:PublicKey/get", "x:Account/set"]
        assert self.admin.calls[0][1]["accountId"] == "st-ana"
        at_rest = self.admin.accounts["st-ana"]["encryptionAtRest"]
        assert at_rest == {"@type": "Enabled", "publicKey": "pk1", "headerProtection": "noConfidentiality",
                           "encryptOnAppend": True, "allowSpamTraining": False}
        assert self.admin.accounts["st-ben"]["encryptionAtRest"] == DISABLED

    def test_turn_off_restores_disabled_and_keeps_keys(self):
        self.turn_on("ana")
        self.switch_on()
        answer = self.call("/api/mail/e2ee/off", "POST", {}, expect=200)
        assert answer["state"] == "off" and answer["fp"] == ""
        assert [k["fp"] for k in answer["keys"]] == [FP_A]
        assert self.admin.accounts["st-ana"]["encryptionAtRest"] == DISABLED
        assert "pk1" in self.admin.keys

        # On again with the same key: the registered key is reused.
        self.admin.calls.clear()
        again = self.call("/api/mail/e2ee/on", "POST", {"fp": FP_A, "confirm": "ENCRYPT"}, expect=200)
        assert again["state"] == "on"
        assert self.admin.methods() == ["x:PublicKey/get", "x:Account/set"]
        assert self.admin.accounts["st-ana"]["encryptionAtRest"]["publicKey"] == "pk1"

    def test_turning_on_needs_the_typed_word(self):
        self.turn_on("ana")
        self.call("/api/mail/e2ee/keys", "POST", self.key_body(), expect=200)
        answer = self.call("/api/mail/e2ee/on", "POST", {"fp": FP_A, "confirm": "encrypt"}, expect=422)
        assert answer["detail"] == "confirm"
        assert self.admin.calls == []

    def test_a_refused_key_is_forgotten_so_another_can_be_tried(self):
        self.turn_on("ana")
        self.call("/api/mail/e2ee/keys", "POST", self.key_body(), expect=200)
        self.admin.refuse_key = "Unsupported key version"
        answer = self.call("/api/mail/e2ee/on", "POST", {"fp": FP_A, "confirm": "ENCRYPT"}, expect=422)
        assert answer["error"] == "key_rejected" and "Unsupported" in answer["detail"]
        assert self.admin.accounts["st-ana"]["encryptionAtRest"] == DISABLED
        assert self.call("/api/mail/e2ee", expect=200)["keys"] == []

        self.admin.refuse_key = ""
        body = self.key_body(fp=FP_B, n=2, algo="curve25519-v4")
        self.call("/api/mail/e2ee/keys", "POST", body, expect=200)
        self.admin.read_fp = FP_B
        assert self.call("/api/mail/e2ee/on", "POST", {"fp": FP_B, "confirm": "ENCRYPT"}, expect=200)["state"] == "on"

    def test_a_key_stalwart_reads_differently_is_refused(self):
        self.turn_on("ana")
        self.call("/api/mail/e2ee/keys", "POST", self.key_body(), expect=200)
        self.admin.read_fp = "c" * 64
        answer = self.call("/api/mail/e2ee/on", "POST", {"fp": FP_A, "confirm": "ENCRYPT"}, expect=422)
        assert answer["error"] == "key_rejected"
        assert self.admin.keys == {} and self.admin.accounts["st-ana"]["encryptionAtRest"] == DISABLED

    def test_a_new_key_replaces_the_old_registration(self):
        self.turn_on("ana")
        self.switch_on()
        self.call("/api/mail/e2ee/keys", "POST", self.key_body(fp=FP_B, n=2), expect=200)
        self.admin.read_fp = FP_B
        self.call("/api/mail/e2ee/on", "POST", {"fp": FP_B, "confirm": "ENCRYPT"}, expect=200)
        assert sorted(self.admin.keys) == ["pk2"]
        assert self.admin.accounts["st-ana"]["encryptionAtRest"]["publicKey"] == "pk2"
        assert {k["fp"] for k in self.call("/api/mail/e2ee", expect=200)["keys"]} == {FP_A, FP_B}

    def test_no_admin_path_is_503_and_changes_nothing(self):
        self.turn_on("ana")
        self.call("/api/mail/e2ee/keys", "POST", self.key_body(), expect=200)
        with mock.patch("aird.next.mail.creds._admin_client", lambda: None):
            answer = self.call("/api/mail/e2ee/on", "POST", {"fp": FP_A, "confirm": "ENCRYPT"}, expect=503)
            assert answer["error"] == "unavailable"
            assert self.call("/api/mail/e2ee", expect=200)["available"] is False
        assert self.call("/api/mail/e2ee", expect=200)["state"] == "off"

    def test_existing_mail_option(self):
        self.turn_on("ana")
        assert self.call("/api/mail/e2ee/existing", "POST", {"want": True}, expect=409)["error"] == "not_on"
        self.switch_on()
        assert self.call("/api/mail/e2ee/existing", "POST", {"want": True}, expect=200)["existing"] is True
        assert self.call("/api/mail/e2ee/existing", "POST", {"want": False}, expect=200)["existing"] is False
        self.call("/api/mail/e2ee/existing", "POST", {"want": "yes"}, expect=422)

    def test_writes_must_be_device_signed(self):
        self.turn_on("ana")
        answer = self.call("/api/mail/e2ee/on", "POST", {"fp": FP_A, "confirm": "ENCRYPT"}, sign=False, expect=401)
        assert answer["error"] == "bad_device_sig"
        assert self.admin.calls == []

    def test_without_a_mailbox(self):
        self.turn_on("dan")
        assert self.call("/api/mail/e2ee", user="dan", expect=200)["mailbox"] is False
        answer = self.call("/api/mail/e2ee/keys", "POST", self.key_body("dan"), user="dan", expect=409)
        assert answer["error"] == "no_mailbox"


class TestKeyChecks(MailE2EETest):
    def test_bad_keys_are_refused(self):
        who = self.turn_on("ana")
        cases = {
            "fp": self.key_body(fp="XYZ"),
            "algo": self.key_body(algo="rsa"),
            "publicKey": self.key_body(publicKey="-----BEGIN PGP PRIVATE KEY BLOCK-----\nx\n-----END PGP PRIVATE KEY BLOCK-----"),
            "sealed": self.key_body(sealed="plain private key"),
            "attest.record.keyHash": self.key_body(record={"keyHash": "x" * 43}),
            "attest.record.address": self.key_body(record={"address": "someone@example.net"}),
            "attest.record.user": self.key_body(record={"user": "ben"}),
        }
        for where, body in cases.items():
            answer = self.call("/api/mail/e2ee/keys", "POST", body, expect=422)
            assert answer["error"] == "malformed" and answer["detail"] == where, (where, answer)
        forged = self.key_body()
        forged["attest"]["sig"] = self.person("ben").current.hsign("mail-pgp", forged["attest"]["record"])
        assert self.call("/api/mail/e2ee/keys", "POST", forged, expect=422)["error"] == "bad_signature"
        assert store.count_keys(self.db, "ana") == 0
        assert who

    def test_a_used_key_cant_be_swapped(self):
        self.turn_on("ana")
        self.switch_on()
        body = self.key_body(n=7)
        assert self.call("/api/mail/e2ee/keys", "POST", body, expect=409)["error"] == "exists"


class TestLookup(MailE2EETest):
    def test_only_owners_with_the_switch_on_are_listed(self):
        self.turn_on("ana")
        self.turn_on("ben")
        self.switch_on("ben", FP_B)
        answer = self.call("/api/mail/e2ee/lookup?a=BEN@example.net&a=cy@example.net&a=x@example.com", expect=200)
        assert [(k["address"], k["user"], k["fp"]) for k in answer["keys"]] == [("ben@example.net", "ben", FP_B)]
        published = answer["keys"][0]
        record = published["attest"]["record"]
        assert record["keyHash"] == checks.key_hash(published["publicKey"]) and record["user"] == "ben"
        assert "sealed" not in published

        self.call("/api/mail/e2ee/off", "POST", {}, user="ben", expect=200)
        assert self.call("/api/mail/e2ee/lookup?a=ben@example.net", expect=200)["keys"] == []

    def test_too_many_addresses(self):
        query = "&".join(f"a=p{i}@example.net" for i in range(51))
        self.call(f"/api/mail/e2ee/lookup?{query}", expect=422)


class TestPush:
    def test_encrypted_mail_says_so(self):
        from aird.next.mail.e2ee import push

        email = {"attachments": [{"type": "application/pgp-encrypted"}, {"type": "application/octet-stream"}]}
        with mock.patch("aird.next.flags.enabled", lambda name: name == "e2ee"):
            assert push.preview_for(email, "") == "🔒 Encrypted"
            assert push.preview_for({"attachments": [{"type": "image/png"}]}, "Hi") == "Hi"
            assert push.preview_for({}, "Hi") == "Hi"
