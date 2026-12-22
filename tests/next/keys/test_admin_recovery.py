"""Admin recovery for managed accounts (docs/e2ee-admin-recovery.md): the deploy setting, the rules,
the recovery key, the admin lock in setup/unlocks/rotate/reset, recovery, unmarking and the sweep command."""

from __future__ import annotations

import io
import json
import os
import re
from types import SimpleNamespace
from unittest import mock

import pytest

from aird.next.keys import adminrecovery, keylog, verify, wire
from aird.next.keys.errors import KeysError
from aird.next.keys.schema import ready
from tests.next.keys.support import NOW, Device, Gen, KeysHttpTest, rand, wrap_for

ON = {adminrecovery.ENV: "1"}
ADMIN = {"X-Test-Role": "admin"}


def log_of(db, user):
    return keylog.entries(ready(db), user)


# --------------------------------------------------------------------------- the deploy setting and the rules


@pytest.mark.parametrize("value", ["1", "true", "TRUE", "yes", "On", " on "])
def test_enabled_values(value):
    with mock.patch.dict(os.environ, {adminrecovery.ENV: value}):
        assert adminrecovery.enabled() is True


@pytest.mark.parametrize("value", ["", "0", "off", "no", "false", "2", "enabled"])
def test_disabled_values(value):
    with mock.patch.dict(os.environ, {adminrecovery.ENV: value}):
        assert adminrecovery.enabled() is False


def test_unset_is_off():
    with mock.patch.dict(os.environ, {}, clear=False):
        os.environ.pop(adminrecovery.ENV, None)
        assert adminrecovery.enabled() is False


def _error(call):
    with pytest.raises(KeysError) as caught:
        call()
    return caught.value


def test_rules_are_checked_and_tidied(conn):
    got = adminrecovery.parse_rules(conn, {
        "domains": ["@Corp.Example.Test", "corp.example.test", "Sub.Other.Test."],
        "people": ["ANA", "ben", "Ben", "nobody", ""],
        "patterns": [r"c.*", r"c.*"],
    })
    assert got.public() == {"domains": ["corp.example.test", "sub.other.test"], "people": ["ana", "ben"], "patterns": ["c.*"]}
    assert adminrecovery.parse_rules(conn, {}).public() == {"domains": [], "people": [], "patterns": []}
    assert _error(lambda: adminrecovery.parse_rules(conn, {"domains": ["localhost"]})).detail == "domains.0"
    assert _error(lambda: adminrecovery.parse_rules(conn, {"domains": ["ok.test", "bad domain.test"]})).detail == "domains.1"
    assert _error(lambda: adminrecovery.parse_rules(conn, {"domains": "corp.test"})).code == "malformed"
    assert _error(lambda: adminrecovery.parse_rules(conn, {"people": [1]})).code == "malformed"
    assert _error(lambda: adminrecovery.parse_rules(conn, [])).code == "malformed"
    assert _error(lambda: adminrecovery.parse_rules(conn, {"domains": [f"d{i}.test" for i in range(201)]})).code == "too_many"
    assert _error(lambda: adminrecovery.parse_rules(conn, {"people": ["ana"] * 5001})).code == "too_many"
    assert _error(lambda: adminrecovery.parse_rules(conn, {"patterns": ["a"] * 21})).code == "too_many"
    bad = _error(lambda: adminrecovery.parse_rules(conn, {"patterns": ["ok", "(unclosed"]}))
    assert bad.status_code == 422 and bad.code == "bad_pattern" and bad.extra == {"index": 1}
    assert _error(lambda: adminrecovery.parse_rules(conn, {"patterns": ["x" * 201]})).extra == {"index": 0}
    assert _error(lambda: adminrecovery.parse_rules(conn, {"patterns": [""]})).code == "bad_pattern"


def test_matching():
    rules = adminrecovery.Rules(
        domains=("corp.example.test",), people=("Ben",), patterns=(r"temp-\d+", r"[^@]+@contractors\.test"),
        compiled=(re.compile(r"temp-\d+", re.IGNORECASE), re.compile(r"[^@]+@contractors\.test", re.IGNORECASE)),
    )
    assert rules.matches("ana", ["ana@corp.example.test"])
    assert rules.matches("ana", ["Ana@Mail.CORP.example.test"]), "a subdomain, any case"
    assert not rules.matches("ana", ["ana@notcorp.example.test"]), "only whole labels"
    assert not rules.matches("ana", ["ana@corp.example.test.evil.test"])
    assert rules.matches("ben") and rules.matches("BEN"), "people ignore case"
    assert rules.matches("TEMP-12") and not rules.matches("temp-12x"), "patterns fullmatch, ignoring case"
    assert not rules.matches("xtemp-1")
    assert rules.matches("zed", ["zed@contractors.test"]) and not rules.matches("zed", ["zed@contractors.test.x"])
    assert not rules.matches("cleo", ["cleo@example.test"])
    assert not adminrecovery.EMPTY.matches("ana", ["ana@corp.example.test"])


def test_managed_uses_the_email_and_the_mailbox_and_caches(conn):
    conn.execute("UPDATE users SET email = 'ana@corp.example.test' WHERE username = 'ana'")
    conn.execute(
        "INSERT INTO mailboxes (username, address, stalwart_id, service_secret, quota_bytes, created_at) VALUES (?, ?, '', '', 0, '')",
        ("ben", "ben@corp.example.test"),
    )
    conn.commit()
    adminrecovery.save_rules(conn, adminrecovery.parse_rules(conn, {"domains": ["corp.example.test"], "patterns": ["dee"]}))
    assert adminrecovery.managed(conn, "ana") and adminrecovery.managed(conn, "ben") and adminrecovery.managed(conn, "DEE")
    assert not adminrecovery.managed(conn, "cleo")
    # Cached for a few seconds: a change made behind its back shows after the cache is dropped.
    conn.execute("UPDATE e2e_config SET value_json = ? WHERE key = 'managed'", (json.dumps({"people": ["cleo"]}),))
    conn.commit()
    assert not adminrecovery.managed(conn, "cleo")
    adminrecovery.forget_cache()
    assert adminrecovery.managed(conn, "cleo") and not adminrecovery.managed(conn, "ana")


def test_key_records_are_checked():
    pub = rand(1216)
    good = {"v": 1, "id": wire.kid(wire.unb64u(pub)), "pub": pub, "created": NOW, "by": "dee", "gen": 1}
    assert verify.admin_key_record(dict(good)) == good
    assert _error(lambda: verify.admin_key_record({**good, "extra": 1})).detail == "record"
    assert _error(lambda: verify.admin_key_record({**good, "id": rand(16)})).detail == "record.id"
    short = rand(1215)
    assert _error(lambda: verify.admin_key_record({**good, "pub": short, "id": wire.kid(wire.unb64u(short))})).detail == "record.pub"
    assert _error(lambda: verify.admin_key_record({**good, "gen": 0})).detail == "record.gen"
    assert _error(lambda: verify.admin_key_record({**good, "v": 2})).detail == "record.v"
    signer = Gen(1)
    stored = {"bundle": {"ed": signer.ed_pk, "pq": signer.pq_pk}}
    verify.check_admin_key_sig(good, signer.hsign("admin-key", good), stored)
    assert _error(lambda: verify.check_admin_key_sig(good, signer.hsign("unlock", good), stored)).code == "bad_signature"
    assert _error(lambda: verify.check_admin_key_sig(good, Gen(1).hsign("admin-key", good), stored)).code == "bad_signature"
    assert "admin-key" in keylog.KINDS and "admin" in verify.UNLOCK_KINDS


# --------------------------------------------------------------------------- HTTP


class RecoveryTest(KeysHttpTest):
    def setUp(self):
        super().setUp()
        env = mock.patch.dict(os.environ, ON)
        env.start()
        self.addCleanup(env.stop)
        adminrecovery.forget_cache()
        self.addCleanup(adminrecovery.forget_cache)

    # -- helpers

    def admin(self, path, method="GET", body=None, **kw):
        """As dee, an admin; on /api/keys/* from dee's first device (reads too) once dee is on."""
        if "device" not in kw and path.startswith("/api/keys/") and "dee" in self.people:
            kw["device"] = self.people["dee"].device.id
        return self.call(path, method, body, user="dee", headers=ADMIN, **kw)

    def off(self):
        os.environ[adminrecovery.ENV] = "0"

    def key_body(self, *, admin="dee", created=NOW, gen=None, by=None, signer=None):
        who = self.person(admin)
        pub = rand(1216)
        record = {"v": 1, "id": wire.kid(wire.unb64u(pub)), "pub": pub, "created": created, "by": by or admin,
                  "gen": gen if gen is not None else who.current.gen}
        return {"record": record, "sig": (signer or who.current).hsign("admin-key", record)}

    def make_key(self, created=NOW):
        if "dee" not in self.people:
            self.turn_on("dee")
        body = self.key_body(created=created)
        assert self.admin("/api/keys/admin/key", "POST", body, expect=200) == {"id": body["record"]["id"]}
        return body

    def lock(self, user, key, *, gen=None):
        who = self.person(user)
        kid = key["record"]["id"]
        who.unlock_pubs[("admin", kid)] = key["record"]["pub"]
        return who.unlock("admin", kid, gen=gen)

    def rules(self, **rules):
        return self.admin("/api/admin/keys/recovery/rules", "PUT", rules, expect=200)

    def add_lock(self, user, key):
        who = self.person(user)
        return self.call("/api/keys/unlocks", "POST", {"unlock": self.lock(user, key)}, user=user, device=who.device.id)

    def turn_on(self, user="ana"):
        """Setup as the web does it: with the admin lock when ``/me`` offers a key (``setUp()`` in lib/e2ee)."""
        who = self.person(user)
        body = who.setup_body()
        offered = self.call("/api/keys/me", user=user).get("adminRecovery")
        if offered:
            body["unlocks"].append(self.lock(user, offered["key"]))
        self.call("/api/keys/setup", "POST", body, user=user, device=who.device.id, session=self.session_for(user), expect=200)
        return who

    def protected(self, user, key):
        """*user* on (turned on now if not yet) and holding the lock for *key* (they must be managed)."""
        on = self.db.execute("SELECT 1 FROM e2e_accounts WHERE username = ?", (user,)).fetchone()
        who = self.person(user) if on else self.turn_on(user)
        if key["record"]["id"] not in self.admin_locks(user):
            assert self.add_lock(user, key)["kind"] == "admin"
        return who

    def audits(self, action):
        return [r[0] for r in self.db.execute("SELECT details FROM audit_log WHERE action = ? ORDER BY id", (action,))]

    def admin_locks(self, user):
        return [r[0] for r in self.db.execute("SELECT id FROM e2e_unlocks WHERE username = ? AND kind = 'admin'", (user,))]

    def rotate_needed(self, user):
        return self.db.execute("SELECT rotate_needed FROM e2e_accounts WHERE username = ?", (user,)).fetchone()[0]

    # -- the deploy setting off

    def test_off_every_route_is_404_and_me_says_nothing(self):
        self.turn_on("dee")
        self.off()
        for path, method in (
            ("/api/admin/keys/recovery", "GET"), ("/api/admin/keys/recovery/preview", "POST"),
            ("/api/admin/keys/recovery/rules", "PUT"), ("/api/admin/keys/recovery/people", "GET"),
            ("/api/keys/admin/key", "POST"), ("/api/keys/admin/recover/ana", "GET"),
            ("/api/keys/admin/recover/ana/approve", "POST"),
        ):
            assert self.admin(path, method, {} if method != "GET" else None, expect=404) == {"error": "not_found"}, path
        me = self.call("/api/keys/me", user="dee")
        assert me["managed"] is False and "adminRecovery" not in me
        # The e2ee flag's own 404 comes first.
        self.world.flags_on.discard("e2ee")
        assert self.admin("/api/admin/keys/recovery", expect=404) == {"error": "disabled"}
        assert self.admin("/api/keys/admin/recover/ana", expect=404) == {"error": "disabled"}

    def test_off_keeps_locks_and_allows_their_removal_and_reset(self):
        key = self.make_key()
        self.rules(people=["ana"])
        ana = self.protected("ana", key)
        self.off()
        me = self.call("/api/keys/me", device=ana.device.id)
        assert me["managed"] is False and "adminRecovery" not in me
        assert [u["kind"] for u in me["unlocks"]].count("admin") == 1, "the lock is kept"
        assert self.add_lock("ana", key) == {"error": "admin_recovery_off"}
        # Setup with a lock is refused too; without, it works as before.
        ben = self.person("ben")
        body = ben.setup_body()
        body["unlocks"].append(self.lock("ben", key))
        assert self.call("/api/keys/setup", "POST", body, user="ben", device=ben.device.id, expect=409)["error"] == "admin_recovery_off"
        # Start over is allowed again.
        fresh = type(ana)("ana")
        self.people["ana"] = fresh
        self.call("/api/keys/reset", "POST", {"confirm": "RESET", **fresh.setup_body()}, device=fresh.device.id,
                  session=self.session_for("ana", "new"), expect=200)

    def test_off_the_lock_may_be_removed(self):
        key = self.make_key()
        self.rules(people=["ana"])
        ana = self.protected("ana", key)
        self.off()
        self.call(f"/api/keys/unlocks/admin/{key['record']['id']}", "DELETE", device=ana.device.id, expect=200)
        assert self.admin_locks("ana") == []
        assert log_of(self.db, "ana")[-1]["subject"] == f"admin/{key['record']['id']}"

    # -- the recovery key

    def test_creating_a_key(self):
        self.turn_on("dee")
        self.turn_on("ana")
        # Admins only; then the record's own checks.
        body = self.key_body(admin="ana")
        assert self.call("/api/keys/admin/key", "POST", body, user="ana", expect=403) == {"error": "admin_only"}
        assert self.admin("/api/keys/admin/key", "POST", self.key_body(by="ana"), expect=422)["detail"] == "record.by"
        assert self.admin("/api/keys/admin/key", "POST", self.key_body(gen=2), expect=422)["detail"] == "record.gen"
        forged = self.key_body()
        forged["record"]["id"] = rand(16)
        assert self.admin("/api/keys/admin/key", "POST", forged, expect=422)["detail"] == "record.id"
        assert self.admin("/api/keys/admin/key", "POST", self.key_body(signer=Gen(1)), expect=422)["error"] == "bad_signature"
        unsigned = self.key_body()
        unsigned["sig"] = self.person("dee").current.hsign("unlock", unsigned["record"])
        assert self.admin("/api/keys/admin/key", "POST", unsigned, expect=422)["error"] == "bad_signature"
        assert self.call("/api/keys/admin/key", "POST", self.key_body(), user="cleo", headers=ADMIN, expect=401)["error"] == \
            "bad_device_sig", "the admin's encryption must be on, from their own device"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_admin_keys").fetchone()[0] == 0
        # The first key.
        first = self.key_body()
        kid = first["record"]["id"]
        assert self.admin("/api/keys/admin/key", "POST", first, expect=200) == {"id": kid}
        entry = log_of(self.db, "dee")[-1]
        assert entry["kind"] == "admin-key" and entry["subject"] == kid
        assert entry["body"] == wire.digest(first["record"]) and keylog.check_chain(log_of(self.db, "dee"))
        assert self.audits("e2ee_admin_key") == [f"id={kid}"]
        # Sending it again changes nothing.
        assert self.admin("/api/keys/admin/key", "POST", first, expect=200) == {"id": kid}
        assert len(log_of(self.db, "dee")) == 5 and len(self.audits("e2ee_admin_key")) == 1
        # A new key retires the old one.
        second = self.key_body(created=NOW + 1000)
        self.admin("/api/keys/admin/key", "POST", second, expect=200)
        rows = {r[0]: r[1] for r in self.db.execute("SELECT id, retired_at FROM e2e_admin_keys")}
        assert rows[kid] is not None and rows[second["record"]["id"]] is None
        assert self.admin("/api/keys/admin/key", "POST", first, expect=409)["error"] == "exists", "an old key can't come back"
        got = self.admin("/api/admin/keys/recovery", expect=200)
        new_id = second["record"]["id"]
        assert got["key"] == {"id": new_id, "by": "dee", "created": NOW + 1000,
                              "fingerprint": " ".join(new_id[i:i + 4] for i in range(0, 22, 4))}
        assert got["history"] == [{"id": kid, "by": "dee", "created": NOW, "retiredAt": rows[kid]}]
        assert '"pub"' not in json.dumps(got) and '"wrap"' not in json.dumps(got)
        # Admin JSON routes: admins only.
        assert self.call("/api/admin/keys/recovery", expect=403)["detail"] == "admin_only"

    # -- /api/keys/me

    def test_me_tells_a_managed_account_about_the_key(self):
        ana = self.turn_on("ana")
        me = self.call("/api/keys/me", device=ana.device.id)
        assert me["managed"] is False and "adminRecovery" not in me
        self.turn_on("dee")
        self.rules(people=["ana"])
        me = self.call("/api/keys/me", device=ana.device.id)
        assert me["managed"] is True and "adminRecovery" not in me, "no key yet"
        key = self.make_key()
        me = self.call("/api/keys/me", device=ana.device.id)
        assert me["adminRecovery"] == {"key": {"record": key["record"], "sig": key["sig"]}, "has": False}
        self.add_lock("ana", key)
        me = self.call("/api/keys/me", device=ana.device.id)
        assert me["adminRecovery"]["has"] is True and any(u["kind"] == "admin" for u in me["unlocks"])
        # Someone who is off but managed sees it too (setup needs it).
        self.rules(people=["ana", "ben"])
        me = self.call("/api/keys/me", user="ben")
        assert me["state"] == "off" and me["managed"] is True and me["adminRecovery"]["has"] is False
        assert self.call("/api/keys/me", user="cleo")["managed"] is False

    # -- setup

    def test_setup_of_a_managed_account_needs_the_lock(self):
        key = self.make_key()
        self.rules(people=["ben"])
        ben = self.person("ben")
        without = ben.setup_body()
        assert self.call("/api/keys/setup", "POST", without, user="ben", device=ben.device.id, expect=422) == \
            {"error": "admin_unlock_missing"}
        stale = ben.setup_body()
        old = self.key_body()
        stale["unlocks"].append(self.lock("ben", old))
        assert self.call("/api/keys/setup", "POST", stale, user="ben", device=ben.device.id, expect=422)["error"] == \
            "admin_unlock_missing"
        twice = ben.setup_body()
        twice["unlocks"] += [self.lock("ben", key), self.lock("ben", old)]
        assert self.call("/api/keys/setup", "POST", twice, user="ben", device=ben.device.id, expect=422)["detail"] == "unlocks.admin"
        assert self.db.execute("SELECT COUNT(*) FROM e2e_accounts WHERE username = 'ben'").fetchone()[0] == 0
        good = ben.setup_body()
        good["unlocks"].append(self.lock("ben", key))
        self.call("/api/keys/setup", "POST", good, user="ben", device=ben.device.id, expect=200)
        assert self.admin_locks("ben") == [key["record"]["id"]]
        assert f"admin/{key['record']['id']}" in [e["subject"] for e in log_of(self.db, "ben") if e["kind"] == "unlock-set"]

    def test_setup_of_an_unmarked_account_refuses_a_lock(self):
        key = self.make_key()
        self.rules(people=["ben"])
        cleo = self.person("cleo")
        body = cleo.setup_body()
        body["unlocks"].append(self.lock("cleo", key))
        assert self.call("/api/keys/setup", "POST", body, user="cleo", device=cleo.device.id, expect=422) == \
            {"error": "malformed", "detail": "unlocks.admin"}
        self.call("/api/keys/setup", "POST", cleo.setup_body(), user="cleo", device=cleo.device.id, expect=200)

    def test_setup_of_a_managed_account_without_a_key_needs_nothing(self):
        self.turn_on("dee")
        self.rules(people=["ben"])
        self.turn_on("ben")

    def test_a_forged_admin_lock_id_is_malformed(self):
        key = self.make_key()
        self.rules(people=["ana"])
        ana = self.turn_on("ana")
        lock = self.lock("ana", key)
        lock["id"] = rand(16)
        assert self.call("/api/keys/unlocks", "POST", {"unlock": lock}, device=ana.device.id, expect=422)["detail"] == "unlock.id"

    # -- adding, swapping and removing the lock

    def test_adding_the_lock_only_for_a_managed_account_and_the_current_key(self):
        key = self.make_key()
        self.rules(people=["ana"])
        ana = self.turn_on("ana")
        cleo = self.turn_on("cleo")
        assert self.call("/api/keys/unlocks", "POST", {"unlock": self.lock("cleo", key)}, user="cleo", device=cleo.device.id,
                         expect=409) == {"error": "admin_key_stale"}
        other = self.key_body()
        assert self.call("/api/keys/unlocks", "POST", {"unlock": self.lock("ana", other)}, device=ana.device.id,
                         expect=409)["error"] == "admin_key_stale"
        bad_sig = self.lock("ana", key)
        bad_sig["sig"] = Gen(1).hsign("unlock", {"v": 1})
        assert self.call("/api/keys/unlocks", "POST", {"unlock": bad_sig}, device=ana.device.id, expect=422)["error"] == "bad_signature"
        assert self.add_lock("ana", key)["id"] == key["record"]["id"]
        assert self.rotate_needed("ana") == 0, "the first lock needs no rotation"

    def test_a_new_key_swaps_the_lock_and_asks_for_a_rotation(self):
        first = self.make_key()
        self.rules(people=["ana"])
        self.protected("ana", first)
        second = self.make_key(created=NOW + 1)
        assert self.call("/api/keys/me")["adminRecovery"]["has"] is False
        assert self.add_lock("ana", first) == {"error": "admin_key_stale"}, "the old key is stale now"
        self.world.published.clear()
        self.add_lock("ana", second)
        assert self.admin_locks("ana") == [second["record"]["id"]]
        kinds = [(e["kind"], e["subject"]) for e in log_of(self.db, "ana")[-2:]]
        assert kinds == [("unlock-remove", f"admin/{first['record']['id']}"), ("unlock-set", f"admin/{second['record']['id']}")]
        assert self.rotate_needed("ana") == 1
        assert {"type": "rotate"} in self.world.events("ana")
        assert keylog.check_chain(log_of(self.db, "ana"))

    def test_removing_the_lock_of_a_managed_account_is_refused(self):
        key = self.make_key()
        self.rules(people=["ana"])
        ana = self.turn_on("ana")
        self.add_lock("ana", key)
        kid = key["record"]["id"]
        assert self.call(f"/api/keys/unlocks/admin/{kid}", "DELETE", device=ana.device.id, expect=409) == {"error": "admin_required"}
        # Neither the kit nor the admin lock counts as an "other method".
        assert self.call("/api/keys/unlocks/passphrase/pass", "DELETE", device=ana.device.id, expect=409)["error"] == "last_unlock"
        passkey = ana.unlock("passkey", rand(32))
        self.call("/api/keys/unlocks", "POST", {"unlock": passkey}, device=ana.device.id, expect=200)
        self.call("/api/keys/unlocks/passphrase/pass", "DELETE", device=ana.device.id, expect=200)
        # No longer managed (a change the rules save didn't sweep, such as a new email): the leftover lock may go.
        self.db.execute("UPDATE e2e_config SET value_json = ? WHERE key = 'managed'", (json.dumps({"people": ["ben"]}),))
        self.db.commit()
        adminrecovery.forget_cache()
        self.call(f"/api/keys/unlocks/admin/{kid}", "DELETE", device=ana.device.id, expect=200)
        assert self.admin_locks("ana") == []
        assert (log_of(self.db, "ana")[-1]["kind"], log_of(self.db, "ana")[-1]["subject"]) == ("unlock-remove", f"admin/{kid}")

    def test_rotation_carries_the_lock(self):
        key = self.make_key()
        self.rules(people=["ana"])
        ana = self.turn_on("ana")
        self.add_lock("ana", key)
        stored = json.loads(self.db.execute("SELECT unlock_json FROM e2e_unlocks WHERE kind = 'admin'").fetchone()[0])
        new = Gen(2)
        body = {
            "bundle": ana.bundle(new, prev=ana.current),
            "keyring": ana.keyring(),
            "unlocks": [{"kind": k, "id": i, "unlock": ana.unlock(k, i, gen=new)} for k, i in (("recovery", "kit"), ("passphrase", "pass"))],
            "devices": [{"id": ana.device.id, "wrap": wrap_for(ana.device.enc), "cert": new.hsign("device", ana.device.record)}],
        }
        answer = self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=422)
        assert answer["missing"]["unlocks"] == [f"admin/{key['record']['id']}"]
        carried = {**stored, "wrap": wrap_for(key["record"]["pub"])}
        body["unlocks"].append({"kind": "admin", "id": key["record"]["id"], "unlock": carried})
        assert self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=200)["gen"] == 2
        after = json.loads(self.db.execute("SELECT unlock_json FROM e2e_unlocks WHERE kind = 'admin'").fetchone()[0])
        assert after["wrap"] == carried["wrap"] and after["sig"] == stored["sig"]
        # Off, rotation still carries a stored lock.
        self.off()
        ana.gens.append(new)
        newer = Gen(3)
        body = {
            "bundle": ana.bundle(newer, prev=new),
            "keyring": ana.keyring(),
            "unlocks": [{"kind": k, "id": i, "unlock": ana.unlock(k, i, gen=newer)} for k, i in (("recovery", "kit"), ("passphrase", "pass"))]
            + [{"kind": "admin", "id": key["record"]["id"], "unlock": {**after, "wrap": wrap_for(key["record"]["pub"])}}],
            "devices": [{"id": ana.device.id, "wrap": wrap_for(ana.device.enc), "cert": newer.hsign("device", ana.device.record)}],
        }
        assert self.call("/api/keys/rotate", "POST", body, device=ana.device.id, expect=200)["gen"] == 3

    # -- start over

    def test_reset_is_refused_while_there_is_an_admin_lock(self):
        key = self.make_key()
        self.rules(people=["ana"])
        self.protected("ana", key)
        fresh = type(self.person("ana"))("ana")
        body = {"confirm": "RESET", **fresh.setup_body()}
        assert self.call("/api/keys/reset", "POST", body, device=fresh.device.id, session=self.session_for("ana", "new"),
                         expect=409) == {"error": "managed"}
        # Managed but still waiting for their device: reset works, and may bring the lock itself.
        self.turn_on("ben")
        self.rules(people=["ben"])
        fresh_ben = type(self.person("ben"))("ben")
        self.people["ben"] = fresh_ben
        body = {"confirm": "RESET", **fresh_ben.setup_body()}
        body["unlocks"].append(self.lock("ben", key))
        self.call("/api/keys/reset", "POST", body, user="ben", device=fresh_ben.device.id,
                  session=self.session_for("ben", "new"), expect=200)
        assert self.admin_locks("ben") == [key["record"]["id"]]

    # -- recovery

    def pending(self, user, name="Pixel 9", created=None):
        phone = Device(user, name=name, platform="android")
        self.call("/api/keys/devices", "POST", {"record": phone.record}, user=user, device=phone.id, expect=200)
        if created is not None:
            self.db.execute("UPDATE e2e_devices SET created_at = ? WHERE device_id = ?", (created, phone.id))
            self.db.commit()
        return phone

    def test_reading_what_recovery_needs(self):
        key = self.make_key()
        path = "/api/keys/admin/recover/ana"
        assert self.admin(path, expect=404) == {"error": "no_lock"}, "off"
        ana = self.turn_on("ana")
        self.rules(people=["ana", "ben"])
        assert self.admin(path, expect=404) == {"error": "no_lock"}, "no lock yet"
        self.add_lock("ana", key)
        older = self.pending("ana", "Old phone", created=1000)
        newer = self.pending("ana", "New phone", created=2000)
        assert self.call(path, user="cleo", expect=403) == {"error": "admin_only"}
        assert self.call(path, user="dee", headers=ADMIN, device="", expect=403)["detail"] == "device_required"
        got = self.admin(path, device=self.person("dee").device.id, expect=200)
        assert set(got) == {"user", "gen", "keyring", "bundles", "unlock", "pending"}
        assert got["user"] == "ana" and got["gen"] == 1 and got["keyring"]["v"] == 1
        assert [b["bundle"] for b in got["bundles"]] == [ana.bundle()["bundle"]]
        assert got["unlock"]["kind"] == "admin" and got["unlock"]["wrap"]["kid"] == key["record"]["id"]
        assert [p["record"]["id"] for p in got["pending"]] == [newer.id, older.id]
        assert self.audits("e2ee_recover_read") == ["user=ana"]
        # Unmarked, or a lock for an old key only: no.
        self.rules(people=["ben"])
        assert self.admin(path, device=self.person("dee").device.id, expect=404) == {"error": "no_lock"}

    def test_a_lock_for_an_old_key_is_not_enough(self):
        key = self.make_key()
        self.rules(people=["ana"])
        self.turn_on("ana")
        self.add_lock("ana", key)
        self.make_key(created=NOW + 1)
        assert self.admin("/api/keys/admin/recover/ana", device=self.person("dee").device.id, expect=404) == {"error": "no_lock"}

    def test_approving_a_device_for_the_person(self):
        key = self.make_key()
        self.rules(people=["ana"])
        ana = self.turn_on("ana")
        self.add_lock("ana", key)
        phone = self.pending("ana")
        dee = self.person("dee")
        path = "/api/keys/admin/recover/ana/approve"
        good = {"device": phone.id, "cert": ana.cert(phone), "wrap": wrap_for(phone.enc)}
        # Admins only, from their own active device, signed.
        assert self.call(path, "POST", good, user="cleo", expect=401)["error"] == "bad_device_sig"
        cleo = self.turn_on("cleo")
        assert self.call(path, "POST", good, user="cleo", device=cleo.device.id, expect=403) == {"error": "admin_only"}
        assert self.admin(path, "POST", good, sign=False, expect=401)["error"] == "bad_device_sig"
        dee_phone = Device("dee")
        self.call("/api/keys/devices", "POST", {"record": dee_phone.record}, user="dee", device=dee_phone.id, expect=200)
        assert self.admin(path, "POST", good, device=dee_phone.id, expect=403)["detail"] == "device_required"
        # The cert must come from ana's current keys; the wrap must be for the device.
        assert self.admin(path, "POST", {**good, "cert": dee.cert(phone)}, expect=422)["error"] == "bad_signature"
        assert self.admin(path, "POST", {**good, "cert": Gen(1).hsign("device", phone.record)}, expect=422)["error"] == "bad_signature"
        assert self.admin(path, "POST", {**good, "wrap": wrap_for(rand(1216))}, expect=422)["error"] == "wrong_key"
        assert self.admin(path, "POST", {**good, "device": "x"}, expect=422)["detail"] == "device"
        assert self.admin(path, "POST", {**good, "device": rand(16)}, expect=404)["error"] == "not_found"
        assert self.admin("/api/keys/admin/recover/cleo/approve", "POST", good, expect=404) == {"error": "no_lock"}
        assert self.db.execute("SELECT state FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()[0] == "pending"
        self.world.mails.clear()
        self.world.notes.clear()
        assert self.admin(path, "POST", good, expect=200) == {"ok": True}
        row = self.db.execute("SELECT state, approved_by FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()
        assert tuple(row) == ("active", "admin:dee")
        entry = log_of(self.db, "ana")[-1]
        assert entry["kind"] == "device-add" and entry["subject"] == phone.id and entry["body"] == wire.digest(phone.record)
        [mail] = self.world.mails
        assert mail["to"] == "ana.backup@example.test" and mail["subject"] == "New device on your Aird account"
        assert "Pixel 9" in mail["body"] and "admin" not in mail["body"].lower()
        [note] = self.world.notes
        assert note["username"] == "ana" and note["kind"] == "keys.device"
        assert self.audits("e2ee_recover") == [f"user=ana, device={phone.id}"]
        assert self.admin(path, "POST", good, expect=409)["error"] == "not_pending"

    def test_normal_approval_is_unchanged(self):
        ana = self.turn_on("ana")
        phone = self.pending("ana")
        body = {"cert": ana.cert(phone), "wrap": wrap_for(phone.enc), "via": "admin"}
        self.call(f"/api/keys/devices/{phone.id}/approve", "POST", body, device=phone.id, expect=200)
        row = self.db.execute("SELECT approved_by FROM e2e_devices WHERE device_id = ?", (phone.id,)).fetchone()
        assert row[0] == "self:unlock", "a person can't claim the admin approved them"

    # -- the admin's rules

    def test_rules_preview_and_status(self):
        key = self.make_key()
        self.db.execute("UPDATE users SET email = 'ana@corp.example.test' WHERE username = 'ana'")
        self.db.execute(
            "INSERT INTO mailboxes (username, address, stalwart_id, service_secret, quota_bytes, created_at) VALUES (?, ?, '', '', 0, '')",
            ("ben", "ben@mail.corp.example.test"),
        )
        self.db.commit()
        self.turn_on("ana")
        rules = {"domains": ["corp.example.test"], "people": ["CLEO"], "patterns": ["e.e"]}
        preview = self.admin("/api/admin/keys/recovery/preview", "POST", rules, expect=200)
        assert preview == {"total": 3, "people": [
            {"user": "ana", "email": "ana@corp.example.test", "state": "on", "lock": "waiting"},
            {"user": "ben", "email": "ben@mail.corp.example.test", "state": "off", "lock": "off"},
            {"user": "cleo", "state": "off", "lock": "off"},
        ]}, "eve's account is switched off; nothing saved yet"
        assert self.admin("/api/admin/keys/recovery")["rules"] == {"domains": [], "people": [], "patterns": []}
        with mock.patch.object(adminrecovery, "MAX_LISTED", 2):
            capped = self.admin("/api/admin/keys/recovery/preview", "POST", rules, expect=200)
        assert capped["total"] == 3 and [p["user"] for p in capped["people"]] == ["ana", "ben"]
        bad = self.admin("/api/admin/keys/recovery/preview", "POST", {"patterns": ["ok", "(("]}, expect=422)
        assert bad == {"error": "bad_pattern", "detail": "1", "index": 1}
        assert self.admin("/api/admin/keys/recovery/preview", "POST", {"patterns": ["a"] * 21}, expect=422)["error"] == "too_many"
        assert self.admin("/api/admin/keys/recovery/preview", "POST", {"domains": ["nodot"]}, expect=422)["error"] == "malformed"
        assert self.call("/api/admin/keys/recovery/preview", "POST", rules, expect=403)["detail"] == "admin_only"
        saved = self.rules(**rules)
        assert saved["rules"] == {"domains": ["corp.example.test"], "people": ["cleo"], "patterns": ["e.e"]}
        assert saved["counts"] == {"managed": 3, "off": 2, "protected": 0, "waiting": 1}
        self.add_lock("ana", key)
        got = self.admin("/api/admin/keys/recovery")
        assert got["counts"] == {"managed": 3, "off": 2, "protected": 1, "waiting": 0}
        people = self.admin("/api/admin/keys/recovery/people", expect=200)
        assert [p["user"] for p in people["people"]] == ["ana", "ben", "cleo"] and people["people"][0]["lock"] == "protected"
        found = self.admin("/api/admin/keys/recovery/people?q=MAIL.CORP", expect=200)
        assert found == {"total": 1, "people": [{"user": "ben", "email": "ben@mail.corp.example.test", "state": "off", "lock": "off"}]}
        assert self.audits("e2ee_managed")[0].startswith("domains=1, people=1, patterns=1, managed=3")

    def test_saving_rules_that_unmark_someone_drops_their_lock(self):
        key = self.make_key()
        self.rules(people=["ana", "ben"])
        self.protected("ana", key)
        self.protected("ben", key)
        self.world.published.clear()
        saved = self.rules(people=["ana"])
        assert saved["counts"]["managed"] == 1
        assert self.admin_locks("ana") == [key["record"]["id"]] and self.admin_locks("ben") == []
        last = log_of(self.db, "ben")[-1]
        assert (last["kind"], last["subject"]) == ("unlock-remove", f"admin/{key['record']['id']}")
        assert keylog.check_chain(log_of(self.db, "ben"))
        assert self.rotate_needed("ben") == 1 and self.rotate_needed("ana") == 0
        assert {"type": "rotate"} in self.world.events("ben")
        assert self.audits("e2ee_managed")[-1].endswith("unmarked=1")
        me = self.call("/api/keys/me", user="ben")
        assert me["managed"] is False and me["rotateNeeded"] is True and "adminRecovery" not in me

    # -- the sweep command

    def test_sweep_command(self):
        key = self.make_key()
        self.rules(people=["ana", "ben"])
        self.protected("ana", key)
        self.protected("ben", key)
        self.off()
        out = io.StringIO()
        assert adminrecovery.main(["sweep", "--db", self.world.path], out=out) == 0
        assert "would remove the admin lock of 2 account(s)" in out.getvalue() and "  ana" in out.getvalue()
        assert self.admin_locks("ana") and self.admin_locks("ben")
        out = io.StringIO()
        assert adminrecovery.main(["sweep", "--yes", "--db", self.world.path], out=out) == 0
        assert "removed the admin lock of 2 account(s)" in out.getvalue()
        assert self.admin_locks("ana") == [] and self.admin_locks("ben") == []
        assert self.rotate_needed("ana") == 1 and self.rotate_needed("ben") == 1
        assert log_of(self.db, "ana")[-1]["kind"] == "unlock-remove" and keylog.check_chain(log_of(self.db, "ana"))
        out = io.StringIO()
        assert adminrecovery.main(["sweep", "--yes", "--db", self.world.path], out=out) == 0
        assert "of 0 account(s)" in out.getvalue()
        assert adminrecovery.main(["nope"]) == 2 and adminrecovery.main(["sweep", "--force"]) == 2
        assert adminrecovery.main(["sweep", "--db", os.path.join(self.world.tmp, "missing.sqlite3")]) == 1
        # With no --db it uses the server's database (aird.constants.DB_PATH, the test one here).
        out = io.StringIO()
        assert adminrecovery.main(["sweep"], out=out) == 0 and "of 0 account(s)" in out.getvalue()

    # -- the email and /api/me

    def test_the_encryption_is_on_email(self):
        self.turn_on("cleo")
        [mail] = [m for m in self.world.mails if m["to"] == "cleo.backup@example.test"]
        assert "not even an admin" in mail["body"]
        self.turn_on("dee")
        self.rules(people=["ben"])
        self.world.mails.clear()
        self.turn_on("ben")
        [mail] = self.world.mails
        assert mail["subject"] == "Encryption is on for your Aird account"
        assert "not even an admin" not in mail["body"] and "nobody can open" not in mail["body"]
        assert "If this wasn't you" in mail["body"]

    def me_flags(self, user, flags):
        from aird.next.core import me

        handler = SimpleNamespace(username=user, db_conn=self.world.connect(), current_user={"username": user},
                                  is_admin_user=lambda: False)
        try:
            with mock.patch("aird.utils.util.get_current_feature_flags", lambda: dict(flags)), \
                    mock.patch.object(me, "plugin_map", lambda username, conn: {}), \
                    mock.patch("aird.next.admin.features.overlay", lambda conn, username, plugins: plugins), \
                    mock.patch("aird.next.shell.current_build", lambda: None):
                return me.me_payload(handler)["flags"]
        finally:
            handler.db_conn.close()

    def test_api_me_flag(self):
        self.turn_on("dee")
        self.rules(people=["ana"])
        assert self.me_flags("ana", {"e2ee": True}) == {"e2ee": True, "e2eeManaged": True}
        assert self.me_flags("ben", {"e2ee": True}) == {"e2ee": True, "e2eeManaged": False}
        assert self.me_flags("ana", {"e2ee": False}) == {"e2ee": False, "e2eeManaged": False}
        self.off()
        assert self.me_flags("ana", {"e2ee": True}) == {"e2ee": True, "e2eeManaged": False}
        os.environ[adminrecovery.ENV] = "1"
        with mock.patch.object(adminrecovery, "managed", side_effect=RuntimeError("boom")):
            assert self.me_flags("ana", {"e2ee": True})["e2eeManaged"] is False, "/api/me never fails"
