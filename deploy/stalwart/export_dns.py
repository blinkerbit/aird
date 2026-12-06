"""Write Stalwart's suggested DNS zone for example.net to deploy/stalwart/dns-zone.stalwart.txt."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ENV = Path(__file__).resolve().parent / "secrets.env"
OUT = Path(__file__).resolve().parent / "dns-zone.stalwart.txt"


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
    got = client.call("x:Domain/get", {"ids": [domain_id]})
    zone = ""
    for item in got.get("list") or []:
        zone = str(item.get("dnsZoneFile") or "")
        break
    if not zone:
        sys.exit("No dnsZoneFile on the domain")
    OUT.write_text(zone.strip() + "\n")
    print(f"Wrote {OUT}")


if __name__ == "__main__":
    main()