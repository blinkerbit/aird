"""The package's hooks: routes, tables, the live topic, the prune job and the flag."""

from __future__ import annotations

import asyncio
import sqlite3

import aird.next.refs as refs
from aird import constants
from aird.next import flags
from aird.next.refs import handlers, schema

TABLES = {"ref_names", "ref_uses", "ref_shares", "ref_access_requests", "ref_mention_log", "ref_failures"}


def test_routes():
    patterns = [pattern for pattern, _ in refs.routes()]
    for wanted in ("/api/refs/resolve", "/api/refs/names", "/api/refs/linked", "/api/refs/uses", "/api/refs/shares",
                   "/api/refs/access", "/api/refs/access/act"):
        assert wanted in patterns
    assert patterns.index("/api/refs/access/act") < next(i for i, p in enumerate(patterns) if p.startswith("/api/refs/access/(")), \
        "the button route comes before the request id route"


def test_ensure_schema_twice(tmp_path):
    conn = sqlite3.connect(tmp_path / "x.sqlite3")
    refs.ensure_schema(conn)
    refs.ensure_schema(conn)
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert TABLES <= names
    conn.close()


def test_ready_makes_the_tables_on_a_bare_database(tmp_path):
    schema.forget_ready()
    conn = sqlite3.connect(tmp_path / "y.sqlite3")
    rows = schema.ready(conn)
    assert rows.execute("SELECT COUNT(*) FROM ref_names").fetchone()[0] == 0
    conn.close()


def test_live_area():
    [area] = refs.live_areas()
    assert area.name == "refs" and area.flag == "references"
    assert area.authorize("ana", None) is True
    assert area.authorize("ana", "someone-else") is False


def test_prune_job(world, conn):
    [job] = refs.jobs()
    assert job.name == "refs.prune" and job.flag == "references" and job.interval_s == 3600
    conn.execute("INSERT INTO ref_failures (ip, at) VALUES ('1.2.3.4', 1)")
    conn.commit()
    asyncio.run(job.run())
    assert conn.execute("SELECT COUNT(*) FROM ref_failures").fetchone()[0] == 0


def test_flag_defaults_on():
    assert flags.REFERENCES in flags.ALL and flags.REFERENCES in flags.DEFAULT_ON
    assert constants.FEATURE_FLAGS.get(flags.REFERENCES) is True
    assert flags.DESCRIPTIONS[flags.REFERENCES]


def test_access_requests_are_a_feed_kind():
    from aird.next.notifications import store

    assert store.GROUP_OF["access.request"] == "shares"


def test_miss_counting_helpers(world, conn):
    for _ in range(3):
        handlers.note_miss(conn, "1.2.3.4")
    assert handlers.misses(conn, "1.2.3.4") == 3 and handlers.misses(conn, "5.6.7.8") == 0
