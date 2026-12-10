"""Listen-port failures stay on the requested port unless retry is opted in."""

import pytest

from aird.main import _start_server, bind_ports


def test_bind_ports_stays_on_requested_port(monkeypatch):
    monkeypatch.delenv("AIRD_PORT_RETRY", raising=False)
    assert bind_ports(8000) == [8000]


def test_bind_ports_retries_when_enabled(monkeypatch):
    monkeypatch.setenv("AIRD_PORT_RETRY", "1")
    assert bind_ports(8000) == [8000, 8001, 8002]


def test_start_server_reports_bind_failure_without_advancing(monkeypatch):
    calls = []

    def bind(port, address=""):
        calls.append((port, address))
        exc = OSError("address already in use")
        exc.errno = 10048
        raise exc

    monkeypatch.delenv("AIRD_PORT_RETRY", raising=False)
    monkeypatch.setattr("aird.main.tornado.netutil.bind_sockets", bind)
    with pytest.raises(OSError):
        _start_server(None, 8000, "localhost", 1)
    assert calls == [(8000, "")]


def test_bind_address_defaults_to_every_interface(monkeypatch):
    from aird.main import bind_address

    monkeypatch.delenv("AIRD_BIND_ADDRESS", raising=False)
    assert bind_address() == ""
    monkeypatch.setenv("AIRD_BIND_ADDRESS", " 127.0.0.1 ")
    assert bind_address() == "127.0.0.1"


def test_start_server_binds_the_configured_address(monkeypatch):
    calls = []

    def bind(port, address=""):
        calls.append((port, address))
        raise OSError("address already in use")

    monkeypatch.delenv("AIRD_PORT_RETRY", raising=False)
    monkeypatch.setenv("AIRD_BIND_ADDRESS", "127.0.0.1")
    monkeypatch.setattr("aird.main.tornado.netutil.bind_sockets", bind)
    with pytest.raises(OSError):
        _start_server(None, 8000, "localhost", 1)
    assert calls == [(8000, "127.0.0.1")]


class _Forked(Exception):
    pass


def test_workers_fork_only_after_the_database_is_prepared(monkeypatch):
    order = []

    def fork(count):
        order.append(("fork", count))
        raise _Forked

    monkeypatch.setattr("aird.main.tornado.netutil.bind_sockets", lambda port, address="": ["socket"])
    monkeypatch.setattr("aird.main._prepare_database_before_fork", lambda: order.append("prepare"))
    monkeypatch.setattr("aird.plugins.chat.hub_bus.production_addr", lambda port: ("127.0.0.1", 0))
    monkeypatch.setattr("aird.plugins.chat.hub_bus.spawn_hub_process", lambda addr, sockets: order.append("hub"))
    monkeypatch.setattr("aird.main.tornado.process.fork_processes", fork)
    with pytest.raises(_Forked):
        _start_server(None, 8000, "localhost", 4)
    assert order == ["prepare", "hub", ("fork", 4)]


def test_prepare_database_before_fork_builds_every_schema_and_closes(monkeypatch, tmp_path):
    import sqlite3

    from aird import main

    monkeypatch.setattr(main, "get_data_dir", lambda: str(tmp_path))
    main._prepare_database_before_fork()
    conn = sqlite3.connect(tmp_path / "aird.sqlite3")
    try:
        names = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    finally:
        conn.close()
    assert {"users", "next_settings", "next_timers"} <= names
    # The old per-section switch's tables are no longer made (existing ones stay until a later release).
    assert not {"next_ui_section", "next_ui_user"} & names
    main._prepare_database_before_fork()  # a second run finds nothing to do


def test_prepare_database_before_fork_never_raises(monkeypatch, caplog):
    from aird import main

    def broken():
        raise OSError("no data dir")

    monkeypatch.setattr(main, "get_data_dir", broken)
    main._prepare_database_before_fork()
    assert "each worker will try" in caplog.text


def test_bulk_tcp_listener_binds_the_configured_address(monkeypatch):
    """AIRD_BULK_PORT's raw TCP listener follows AIRD_BIND_ADDRESS too."""
    import types

    from aird import main
    from aird.core.bulk import tcp_server

    monkeypatch.setenv("AIRD_BIND_ADDRESS", "127.0.0.1")
    monkeypatch.setenv("AIRD_BULK_PORT", "0")
    monkeypatch.setattr("aird.main.tornado.process.task_id", lambda: None)
    # start() sets the module's globals; put them back afterwards.
    for name in ("_server", "_bulk_tcp_port"):
        monkeypatch.setattr(tcp_server, name, getattr(tcp_server, name, None), raising=False)
    app = types.SimpleNamespace(settings={"app_context": object(), "cookie_secret": "s"})
    main._maybe_start_bulk_server(app, 8000)
    server = app.settings["bulk_tcp_server"]
    try:
        assert server._sock.getsockname()[0] == "127.0.0.1"
        assert server.port > 0
    finally:
        server.stop()
