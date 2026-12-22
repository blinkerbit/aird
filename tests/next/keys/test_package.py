"""The package's hooks: routes, tables, the live topic, the jobs, the flag and the Python API."""

from __future__ import annotations

import sqlite3

import aird.next.keys as keys
from aird import constants
from aird.next import flags
from aird.next.keys import schema
from tests.next.keys.support import KeysHttpTest, space_path

ROUTES = (
    "/api/keys/me", "/api/keys/setup", "/api/keys/unlocks", "/api/keys/rotate", "/api/keys/reset", "/api/keys/kit-email",
    "/api/keys/devices", "/api/keys/people", "/api/keys/grants", "/api/keys/migrations", "/api/keys/spaces/batch",
    "/api/keys/vault-shares", "/api/admin/keys/settings", "/api/admin/keys/people",
)


def test_routes():
    patterns = [pattern for pattern, _ in keys.routes()]
    for wanted in ROUTES:
        assert wanted in patterns, wanted
    assert patterns.index("/api/keys/spaces/batch") < next(i for i, p in enumerate(patterns) if p.startswith("/api/keys/spaces/(")), \
        "batch comes before the space id route"
    assert any(p.startswith("/v/") for p in patterns)
    assert any(p.startswith("/api/public/vault/") for p in patterns)


def test_ensure_schema_twice(tmp_path):
    conn = sqlite3.connect(tmp_path / "x.sqlite3")
    keys.ensure_schema(conn)
    keys.ensure_schema(conn)
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert set(schema.TABLES) <= names
    conn.close()


def test_ready_makes_the_tables_on_a_bare_database(tmp_path):
    schema.forget_ready()
    conn = sqlite3.connect(tmp_path / "y.sqlite3")
    rows = schema.ready(conn)
    assert rows.execute("SELECT COUNT(*) FROM e2e_accounts").fetchone()[0] == 0
    conn.close()


def test_live_area():
    [area] = keys.live_areas()
    assert area.name == "keys" and area.flag == "e2ee"
    assert area.authorize("ana", None) is True
    assert area.authorize("ana", "x") is False


def test_jobs():
    import aird.next.keys.upkeep  # noqa: F401 - importing the module must not replace the hook

    assert callable(keys.jobs) and len(keys.jobs()) == 3
    found = {job.name: job for job in keys.jobs()}
    assert set(found) == {"keys.sweep", "keys.inactive", "keys.vacuum"}
    assert all(job.flag == "e2ee" for job in found.values())
    assert found["keys.sweep"].interval_s == 60 and found["keys.inactive"].interval_s == 86_400


def test_flag_exists_and_is_off_by_default():
    assert flags.E2EE == "e2ee" == keys.FLAG
    assert flags.E2EE in flags.ALL and flags.E2EE not in flags.DEFAULT_ON
    assert constants.FEATURE_FLAGS.get(flags.E2EE) is False
    assert flags.DESCRIPTIONS[flags.E2EE]


def test_python_api_is_exported():
    for name in ("register_space_kind", "space_state", "members_changed", "require_sealed", "is_sealed", "forget_space",
                 "sealed_push", "vault_rel", "is_on", "enabled", "PlainRejected", "FLAG", "check_migration_rate"):
        assert hasattr(keys, name), name
    assert issubclass(keys.PlainRejected, Exception)


def test_device_notifications_are_a_feed_kind():
    from aird.next.notifications import store

    conn = sqlite3.connect(":memory:")
    keys.ensure_schema(conn)
    conn.close()
    assert store.GROUP_OF["keys.device"] == "security"


def test_vault_rel():
    assert keys.vault_rel(".aird-vault/root/abc.e2e")
    assert keys.vault_rel("/.aird-vault")
    assert keys.vault_rel(".AIRD-VAULT\\x")
    assert not keys.vault_rel("data/.aird-vault/x")
    assert not keys.vault_rel(".aird-vaults/x")
    assert not keys.vault_rel(None)


class FlagOff(KeysHttpTest):
    def test_every_route_answers_404_disabled(self):
        self.world.flags_on.discard("e2ee")
        for path, method in (
            ("/api/keys/me", "GET"), ("/api/keys/setup", "POST"), ("/api/keys/devices", "GET"), ("/api/keys/devices", "POST"),
            ("/api/keys/people?u=ben", "GET"), ("/api/keys/grants", "GET"), ("/api/keys/migrations/chat", "PUT"),
            (space_path("self:ana"), "GET"), (space_path("self:ana", "/epochs"), "POST"), ("/api/keys/spaces/batch", "POST"),
            ("/api/keys/vault/ana/root", "GET"), ("/api/keys/vault-shares", "POST"), ("/api/admin/keys/settings", "GET"),
            ("/api/public/vault/AAAAAAAAAAAAAAAAAAAAAA", "GET"), ("/api/keys/kit-email", "POST"),
        ):
            data = self.call(path, method, {} if method != "GET" else None)
            assert data == {"error": "disabled"}, (path, data)
        page = self.raw("/v/AAAAAAAAAAAAAAAAAAAAAA", user=None)
        assert page.code == 404 and b"<script" not in page.body

    def test_signed_out_is_401_and_writes_need_xsrf(self):
        assert self.raw("/api/keys/me", user=None).code == 401
        response = self.fetch("/api/keys/setup", method="POST", body="{}", headers={"X-Test-User": "ana"}, raise_error=False)
        assert response.code == 403

    def test_python_api_with_the_flag_off(self):
        self.world.flags_on.discard("e2ee")
        self.turn_on_raw()
        assert keys.is_on(self.db, "ana") is False
        state = keys.space_state(self.db, "self:ana")
        assert not state.e2e and state.epoch == 0 and state.waiting == []
        keys.require_sealed(self.db, "self:ana", {"title": "plain"})
        keys.members_changed(self.db, "self:ana")
        assert self.db.execute("SELECT COUNT(*) FROM e2e_space_members").fetchone()[0] == 0, "nothing written"

    def turn_on_raw(self):
        self.db.execute(
            "INSERT INTO e2e_accounts (username, state, gen, keyring_json, rotate_needed, created_at, updated_at) "
            "VALUES ('ana', 'on', 1, '{}', 0, 1, 1)"
        )
        self.db.execute(
            "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, rotate_needed, ready, created_at, updated_at) "
            "VALUES ('self:ana', 'self', 'ana', 'e2e', 1, 0, 1, 1, 1)"
        )
        self.db.commit()


def test_an_old_log_table_gets_the_why_column(tmp_path):
    conn = sqlite3.connect(tmp_path / "old.sqlite3")
    conn.execute(
        "CREATE TABLE e2e_log (seq INTEGER PRIMARY KEY, username TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, "
        "body TEXT NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL)"
    )
    conn.commit()
    keys.ensure_schema(conn)
    keys.ensure_schema(conn)
    assert "why" in {r[1] for r in conn.execute("PRAGMA table_info(e2e_log)")}
    conn.close()
