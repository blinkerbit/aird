"""Start Aird exactly like ``python -m aird``, after checking it is safe for staging.

    python scripts/staging/aird_launch.py --root ... --port 28601 -mu --workers 4

It runs the ``aird`` package as ``__main__`` with the arguments it was given, so
the start-up path is today's, workers included. Before that it refuses to start
unless all of these hold:

* ``aird`` is imported from the checkout (``AIRD_STAGING_CHECKOUT``), not from the
  editable install in Aird's virtualenv. Run it from the checkout with
  PYTHONPATH set to the checkout.
* ``AIRD_STAGING=1``.
* The checkout's Aird reads ``AIRD_BIND_ADDRESS`` and it is 127.0.0.1: staging may
  listen on loopback only. Older checkouts (``main`` up to now, branches cut before
  aird-next 60e5053) would listen on every interface, so they are refused.

Aird itself creates the database before its workers fork (60e5053), so the kit no
longer does.
"""

from __future__ import annotations

import os
import runpy
import sys

# Drop this script's folder from the import path: only the checkout provides modules.
_HERE = os.path.dirname(os.path.realpath(__file__))
sys.path[:] = [p for p in sys.path if os.path.realpath(p or ".") != _HERE]

_LOOPBACK = "127.0.0.1"


def main() -> None:
    checkout = os.path.realpath(os.environ.get("AIRD_STAGING_CHECKOUT", ""))
    import aird

    loaded = os.path.realpath(os.path.dirname(os.path.dirname(aird.__file__)))
    if not checkout or loaded != checkout:
        sys.exit(f"aird_launch: refusing to start: imported aird from {loaded}, expected {checkout or '?'}")
    if os.environ.get("AIRD_STAGING") != "1":
        sys.exit("aird_launch: refusing to start without AIRD_STAGING=1")
    import aird.main

    bind_address = getattr(aird.main, "bind_address", None)
    if bind_address is None:
        sys.exit(
            "aird_launch: refusing to start: this checkout's Aird ignores AIRD_BIND_ADDRESS and would "
            "listen on every interface. Merge aird-next (60e5053 or later) into it first."
        )
    if bind_address() != _LOOPBACK:
        sys.exit(f"aird_launch: refusing to start without AIRD_BIND_ADDRESS={_LOOPBACK}")
    sys.argv = ["aird", *sys.argv[1:]]
    runpy.run_module("aird", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
