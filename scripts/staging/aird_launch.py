"""Start Aird exactly like ``python -m aird``, but listening on loopback only.

Aird binds its port on every interface (``aird/main.py`` passes ``address=""``),
and staging may only use 127.0.0.1. This wrapper pins the address of the one
bind call, then runs the ``aird`` package as ``__main__`` with the arguments it
was given, so everything else is today's start-up path, workers included.

    python scripts/staging/aird_launch.py --root ... --port 28601 -mu --workers 4

Run it from the checkout with PYTHONPATH set to the checkout, so the checkout's
code is imported rather than the editable install in Aird's virtualenv. It
refuses to start otherwise.

It also creates and migrates the database once before Aird forks. aird/main.py
runs init_db in every worker at the same moment; on a new database, or when a
checkout adds a column, one worker can lose that race ("duplicate column
name"), log "DB_CONN set to None" and keep serving without a database (sign-in
then fails on that worker only). Done here first, the workers find nothing to
change.
"""

from __future__ import annotations

import os
import runpy
import sys

# Drop this script's folder from the import path: only the checkout provides modules.
_HERE = os.path.dirname(os.path.realpath(__file__))
sys.path[:] = [p for p in sys.path if os.path.realpath(p or ".") != _HERE]

import tornado.netutil  # noqa: E402

_LOOPBACK = "127.0.0.1"
_bind_sockets = tornado.netutil.bind_sockets


def _loopback_bind_sockets(port, address=None, *args, **kwargs):
    return _bind_sockets(port, _LOOPBACK, *args, **kwargs)


def _prepare_database() -> None:
    from aird.database.db import get_data_dir
    from aird.db import init_db
    from aird.main import _open_db_connection

    data_dir = get_data_dir()
    os.makedirs(data_dir, exist_ok=True)
    conn = _open_db_connection(os.path.join(data_dir, "aird.sqlite3"))
    try:
        init_db(conn)
    finally:
        conn.close()


def main() -> None:
    checkout = os.path.realpath(os.environ.get("AIRD_STAGING_CHECKOUT", ""))
    import aird

    loaded = os.path.realpath(os.path.dirname(os.path.dirname(aird.__file__)))
    if not checkout or loaded != checkout:
        sys.exit(f"aird_launch: refusing to start: imported aird from {loaded}, expected {checkout or '?'}")
    if os.environ.get("AIRD_STAGING") != "1":
        sys.exit("aird_launch: refusing to start without AIRD_STAGING=1")
    _prepare_database()
    tornado.netutil.bind_sockets = _loopback_bind_sockets
    sys.argv = ["aird", *sys.argv[1:]]
    runpy.run_module("aird", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
