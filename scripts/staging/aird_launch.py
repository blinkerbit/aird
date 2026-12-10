"""Start Aird exactly like ``python -m aird``, after checking it is safe for staging.

    python scripts/staging/aird_launch.py --root ... --port 28601 -mu --workers 4

It runs the ``aird`` package as ``__main__`` with the arguments it was given, so
the start-up path is today's, workers included. Before that it refuses to start
unless all of these hold:

* ``aird`` is imported from the checkout (``AIRD_STAGING_CHECKOUT``), not from the
  editable install in Aird's virtualenv. Run it from the checkout with
  PYTHONPATH set to the checkout.
* ``AIRD_STAGING=1``.
* ``AIRD_MAIL_ENV`` names the kit's own mail.env. Without it, Aird's mail settings
  fall back to the server's /opt/aird-home/mail.env, production's, with the live
  Stalwart admin token (checkouts before aird-next 9c104a4).
* The checkout's Aird reads ``AIRD_BIND_ADDRESS`` and it is 127.0.0.1: staging may
  listen on loopback only. Older checkouts (``main`` up to now, branches cut before
  aird-next 60e5053) would listen on every interface, so they are refused.

With ``AIRD_STAGING_OUTBOUND_LOG`` set, it also logs every try Aird makes to reach
past loopback (see ``_watch_outbound``).

Aird itself creates the database before its workers fork (60e5053), so the kit no
longer does.
"""

from __future__ import annotations

import ipaddress
import json
import os
import runpy
import socket
import sys
import time

# Drop this script's folder from the import path: only the checkout provides modules.
_HERE = os.path.dirname(os.path.realpath(__file__))
sys.path[:] = [p for p in sys.path if os.path.realpath(p or ".") != _HERE]

_LOOPBACK = "127.0.0.1"
_PRODUCTION_HOME = "/opt/aird-home/"

_WATCHED = frozenset({"socket.connect", "socket.sendto", "socket.sendmsg", "socket.getaddrinfo",
                      "socket.gethostbyname", "socket.gethostbyaddr"})
_LOCAL_NAMES = frozenset({"localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"})
_MAX_LINES = 1000  # per process, so a retry loop cannot fill the disk


def _names_on_this_box() -> frozenset[str]:
    """Names found without asking DNS: this host's name and those in /etc/hosts."""
    names = {socket.gethostname().lower()}
    try:
        with open("/etc/hosts", encoding="utf-8", errors="replace") as hosts:
            for line in hosts:
                names.update(name.lower() for name in line.split("#", 1)[0].split()[1:])
    except OSError:
        pass
    return frozenset(names | _LOCAL_NAMES)


def _is_local(host: object, names: frozenset[str] = _LOCAL_NAMES) -> bool:
    """Loopback, the unspecified address (binding), a name in ``names``, or no host at all.

    A name in /etc/hosts may still point past loopback; the connect that follows
    is then logged.
    """
    if host is None:
        return True
    if isinstance(host, bytes):
        host = host.decode(errors="replace")
    if not isinstance(host, str):
        return False
    host = host.strip().rstrip(".").lower()
    if not host or host in names:
        return True
    try:
        ip = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        return False  # a name: looking it up already asks outside
    mapped = getattr(ip, "ipv4_mapped", None)
    return ip.is_loopback or ip.is_unspecified or bool(mapped and mapped.is_loopback)


def _watch_outbound(path: str, checkout: str) -> None:
    """Log each try Aird makes to reach past loopback: one JSON object per line.

    Python raises an audit event for every socket connect, send-to and name lookup,
    whichever library makes it, and the hook carries over into the forked workers.
    So the log shows what Aird's Python code really did; programs Aird starts are
    not seen. ``kit.sh prove-no-outbound`` reads it.
    """
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    package = os.path.join(checkout, "aird") + os.sep
    inet = (socket.AF_INET, socket.AF_INET6)
    names = _names_on_this_box()
    written = [0]

    def record(event: str, host: object, port: object) -> None:
        if written[0] >= _MAX_LINES:
            return
        written[0] += 1
        frame = sys._getframe(1)
        where = "?"
        while frame is not None:  # the checkout's code that asked
            if frame.f_code.co_filename.startswith(package):
                where = f"{frame.f_code.co_filename[len(checkout) + 1:]}:{frame.f_lineno}"
                break
            frame = frame.f_back
        if isinstance(host, bytes):
            host = host.decode(errors="replace")
        entry = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "pid": os.getpid(),
                 "event": event.removeprefix("socket."), "host": str(host), "port": port, "from": where}
        os.write(fd, (json.dumps(entry, default=str) + "\n").encode())

    def hook(event: str, args: tuple) -> None:
        if event not in _WATCHED:
            return
        try:
            if event in ("socket.connect", "socket.sendto", "socket.sendmsg"):
                sock, address = args[0], args[1]
                if getattr(sock, "family", None) in inet and isinstance(address, tuple) and address \
                        and not _is_local(address[0]):  # a connect by name: only loopback names pass
                    record(event, address[0], address[1] if len(address) > 1 else None)
            elif not _is_local(args[0], names):
                record(event, args[0], args[1] if event == "socket.getaddrinfo" else None)
        except Exception:  # noqa: BLE001 - never fail the call being audited
            pass

    sys.addaudithook(hook)


def staging_mail_env() -> str:
    """Why AIRD_MAIL_ENV cannot stand in for the kit's mail.env, or "" when it can.

    Aird's loader reads the first of these that is a file: AIRD_MAIL_ENV, the
    root's mail.env, then the server's /opt/aird-home/mail.env. So AIRD_MAIL_ENV
    must be a file (not /dev/null), and not production's.
    """
    path = os.environ.get("AIRD_MAIL_ENV", "").strip()
    if not path:
        return "AIRD_MAIL_ENV is not set"
    if os.path.realpath(path).startswith(_PRODUCTION_HOME):
        return f"AIRD_MAIL_ENV points into production's {_PRODUCTION_HOME}"
    if not os.path.isfile(path):
        return f"AIRD_MAIL_ENV={path} is not a file"
    return ""


def main() -> None:
    checkout = os.path.realpath(os.environ.get("AIRD_STAGING_CHECKOUT", ""))
    problem = staging_mail_env()
    if problem:
        sys.exit(f"aird_launch: refusing to start: {problem}. Aird could read production's mail "
                 f"settings from {_PRODUCTION_HOME}mail.env. Start it with up.sh")
    if os.environ.get("AIRD_STAGING_OUTBOUND_LOG"):
        _watch_outbound(os.environ["AIRD_STAGING_OUTBOUND_LOG"], checkout)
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
