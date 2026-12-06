"""Apply the Aird mailbox limits after the Stalwart setup wizard.

Reads deploy/stalwart/secrets.env. Creates nothing until AIRD_STALWART_TOKEN is set.
The wizard must already contain the domain example.net.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ENV = Path(__file__).resolve().parent / "secrets.env"


def _load() -> None:
    if not ENV.is_file():
        sys.exit(f"Missing {ENV}")
    for line in ENV.read_text().splitlines():
        text = line.strip()
        if not text or text.startswith("#") or "=" not in text:
            continue
        key, value = text.split("=", 1)
        import os

        os.environ[key.strip()] = value.strip()


def main() -> None:
    _load()
    sys.path.insert(0, str(ROOT))
    from aird.mail.stalwart import client_from_env

    client = client_from_env()
    if client is None:
        sys.exit("Set AIRD_STALWART_URL and AIRD_STALWART_TOKEN")
    domain_id = client.domain_id()
    client.ensure_outbound_throttle()
    client.ensure_http_access_control()
    client.ensure_mail_clients()
    print(f"domain {domain_id}: 2 GB quota on new mailboxes, 10 outgoing messages per mailbox per day")
    print("HTTP on 443: CalDAV and autoconfig only; /admin and /jmap return 404 from the internet")
    print("Verify: curl -s -o /dev/null -w '%{http_code}' https://mail.example.net/admin  # expect 404")
    print("Verify: curl -s -o /dev/null -w '%{http_code}' https://mail.example.net/.well-known/caldav  # expect 307/200")


if __name__ == "__main__":
    main()
