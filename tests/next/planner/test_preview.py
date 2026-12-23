"""The Planner's rollout list (``planner_preview``): open with no list, closed when it can't be read."""

from __future__ import annotations

import sqlite3

from aird.db.config import save_json_server_config, save_server_config
from aird.next import planner


def _conn() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE server_config (key TEXT PRIMARY KEY, value TEXT)")
    return conn


def test_no_list_lets_everyone_in():
    conn = _conn()
    assert planner.preview_allows(conn, "ana")


def test_an_empty_list_lets_everyone_in():
    conn = _conn()
    save_json_server_config(conn, planner.PREVIEW, {"people": []})
    assert planner.preview_allows(conn, "ana")


def test_a_list_lets_only_its_people_in():
    conn = _conn()
    save_json_server_config(conn, planner.PREVIEW, {"people": ["test"]})
    assert planner.preview_allows(conn, "test")
    assert not planner.preview_allows(conn, "ana")


def test_a_database_error_keeps_people_out():
    # load_server_config turns errors into {}, which would read as "no list": open to all.
    conn = sqlite3.connect(":memory:")  # no server_config table
    assert not planner.preview_allows(conn, "ana")


def test_a_bad_value_keeps_people_out():
    conn = _conn()
    save_server_config(conn, {planner.PREVIEW: "not json"}, bump_revision=False)
    assert not planner.preview_allows(conn, "ana")
    save_server_config(conn, {planner.PREVIEW: '["test"]'}, bump_revision=False)
    assert not planner.preview_allows(conn, "test")
