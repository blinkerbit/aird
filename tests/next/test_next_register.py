"""Package discovery and route registration for aird/next."""

from __future__ import annotations

import sqlite3
import sys
import textwrap

import pytest
import tornado.web

import aird.next
from aird.next import live, register


@pytest.fixture
def fake_packages(tmp_path, monkeypatch):
    """Add packages zz_good, zz_broken and zz_taken beside the real ones."""
    packages = {
        "zz_good": """
            import tornado.web
            from aird.next.live import TopicArea

            class Handler(tornado.web.RequestHandler):
                pass

            def ensure_schema(conn):
                conn.execute("CREATE TABLE IF NOT EXISTS zz_good_rows (id TEXT PRIMARY KEY)")

            def routes():
                return [(r"/api/zz/good", Handler), tornado.web.url(r"/api/zz/named", Handler)]

            def live_areas():
                return [TopicArea("zzgood", authorize=lambda user, scope: True)]
        """,
        "zz_broken": "raise RuntimeError('broken on purpose')\n",
        "zz_taken": """
            import tornado.web

            def routes():
                return [(r"/files/(.*)", tornado.web.RequestHandler)]
        """,
    }
    for name, body in packages.items():
        folder = tmp_path / name
        folder.mkdir()
        (folder / "__init__.py").write_text(textwrap.dedent(body))
    monkeypatch.setattr(aird.next, "__path__", [*aird.next.__path__, str(tmp_path)])
    monkeypatch.setattr(register, "_found", None)
    monkeypatch.setattr(live, "_areas", {})
    monkeypatch.setattr(live, "_transport", None)  # core's routes() installs the socket transport
    yield
    for name in packages:
        sys.modules.pop(f"aird.next.{name}", None)
    register._found = None


def test_real_packages_import_and_core_comes_first():
    found = [register.package_name(m) for m in register.discover(refresh=True)]
    assert found and found[0] == "core"
    assert "contracts" not in found


def test_register_adds_routes_last_and_isolates_failures(fake_packages, caplog):
    routes = [(r"/files/(.*)", tornado.web.RequestHandler)]
    conn = sqlite3.connect(":memory:")
    added = register.register_next(routes, conn)

    # Real packages (core, …) add their own routes; only the fakes' are checked here.
    assert [p for p in added if p.startswith("/api/zz/")] == ["/api/zz/good", "/api/zz/named"]
    assert register.route_pattern(routes[0]) == "/files/(.*)"  # existing route still first
    assert [register.route_pattern(r) for r in routes[1:]] == added
    assert conn.execute("SELECT name FROM sqlite_master WHERE name = 'zz_good_rows'").fetchone()
    assert "zzgood" in live.areas()
    assert "zz_broken failed to import" in caplog.text
    assert "/files/(.*) is already taken" in caplog.text


def test_register_without_database_still_adds_routes(fake_packages, monkeypatch):
    import aird.constants as constants

    monkeypatch.setattr(constants, "DB_CONN", None, raising=False)
    routes: list = []
    assert "/api/zz/good" in register.register_next(routes)


def test_route_pattern_accepts_tuples_and_urlspecs():
    assert register.route_pattern((r"/a/(\d+)", object)) == r"/a/(\d+)"
    assert register.route_pattern(tornado.web.url(r"/b", tornado.web.RequestHandler)) == "/b"
