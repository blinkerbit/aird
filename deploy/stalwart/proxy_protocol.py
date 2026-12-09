#!/usr/bin/env python3
"""Let Stalwart see the real client behind outlook_proxy.py.

The proxy reaches Stalwart through Docker's published ports 127.0.0.1:1993
and 127.0.0.1:1465, so every proxied client arrives from the Docker gateway.
The proxy now opens each of those connections with a PROXY protocol line.
This script:

- makes the IMAP (993) and submission (465) listeners read that line, and
  trust it only from the gateway. The global proxyTrustedNetworks stays
  empty, because it would apply to every listener, and Aird's JMAP calls
  reach port 443 from the same gateway without a PROXY line;
- keeps the never-block list to 127.0.0.1 and the gateway;
- logs IMAP/SMTP connections, failed logins and bans to `docker logs stalwart`.

    python3 deploy/stalwart/proxy_protocol.py           # show what would change
    python3 deploy/stalwart/proxy_protocol.py --apply   # change it
    python3 deploy/stalwart/proxy_protocol.py --undo    # stop reading PROXY again

--undo only clears the two listeners. Install the old outlook_proxy.py with it.
Listener changes take effect after a restart. Restart Stalwart, then the proxy:

    sudo docker restart stalwart && sudo systemctl restart outlook-mail-proxy
"""

from __future__ import annotations

import argparse
import json
import ssl
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ENV = Path("/opt/aird-home/mail.env")
# docker inspect stalwart --format '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}'
GATEWAY = "172.19.0.1"
PROXIED_PORTS = {993, 465}
REMOVE_ALLOWED = ("172.16.0.0/12",)
LOG_EVENTS = (
    "imap.connection-start",
    "smtp.connection-start",
    "auth.failed",
    "network.proxy-error",
    "security.authentication-ban",
    "security.abuse-ban",
    "security.scan-ban",
    "security.loiter-ban",
    "security.ip-blocked",
)


def load_env(path: Path) -> dict[str, str]:
    values = {}
    for line in path.read_text().splitlines():
        text = line.strip()
        if text and not text.startswith("#") and "=" in text:
            key, value = text.split("=", 1)
            values[key.strip()] = value.strip().strip("'\"")
    return values


class Api:
    def __init__(self, base_url: str, token: str) -> None:
        self.url = base_url.rstrip("/") + "/jmap/"
        self.token = token
        self.tls = ssl.create_default_context()
        if urllib.parse.urlsplit(base_url).hostname in ("127.0.0.1", "localhost", "::1"):
            # Same as Aird: the certificate names mail.example.net, not loopback.
            self.tls.check_hostname = False
            self.tls.verify_mode = ssl.CERT_NONE

    def call(self, method: str, arguments: dict) -> dict:
        body = json.dumps(
            {
                "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
                "methodCalls": [[method, arguments, "c0"]],
            }
        ).encode()
        request = urllib.request.Request(
            self.url,
            data=body,
            method="POST",
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, context=self.tls, timeout=30) as response:
            data = json.load(response)
        name, result, _ = (data.get("methodResponses") or [["error", {}, ""]])[0]
        if name == "error":
            sys.exit(f"{method} failed: {result.get('type')} {result.get('description') or ''}".strip())
        for key in ("notCreated", "notUpdated", "notDestroyed"):
            if result.get(key):
                sys.exit(f"{method} refused: {json.dumps(result[key])}")
        return result

    def get_all(self, kind: str) -> list[dict]:
        ids = self.call(f"{kind}/query", {}).get("ids") or []
        if not ids:
            return []
        return self.call(f"{kind}/get", {"ids": ids}).get("list") or []


def ports(listener: dict) -> list[int]:
    return sorted({int(addr.rsplit(":", 1)[1]) for addr in listener.get("bind") or {}})


def backup(api: Api, path: Path) -> None:
    """Save the settings this script can change. Tracers: type and state only."""
    system = api.call("x:SystemSettings/get", {"ids": ["singleton"]}).get("list") or [{}]
    state = {
        "listeners": api.get_all("x:NetworkListener"),
        "proxyTrustedNetworks": system[0].get("proxyTrustedNetworks"),
        "allowedIps": api.get_all("x:AllowedIp"),
        "tracers": [
            {key: t.get(key) for key in ("id", "@type", "enable", "level", "eventsPolicy")}
            for t in api.get_all("x:Tracer")
        ],
    }
    path.touch(mode=0o600, exist_ok=False)
    path.write_text(json.dumps(state, indent=1) + "\n")
    print(f"Saved current settings to {path}")


def undo(api: Api) -> list[tuple[str, dict]]:
    calls = []
    for item in api.get_all("x:NetworkListener"):
        if PROXIED_PORTS & set(ports(item)) and item.get("overrideProxyTrustedNetworks"):
            print(f"listener {item.get('name') or item['id']} {ports(item)}: stop reading PROXY")
            calls.append(
                ("x:NetworkListener/set", {"update": {item["id"]: {"overrideProxyTrustedNetworks": {}}}})
            )
    return calls


def plan(api: Api, gateway: str) -> tuple[list[str], list[tuple[str, dict]]]:
    notes: list[str] = []
    calls: list[tuple[str, dict]] = []

    for item in api.get_all("x:NetworkListener"):
        name = f"listener {item.get('name') or item['id']} {ports(item)}"
        trusted = sorted(item.get("overrideProxyTrustedNetworks") or {})
        if PROXIED_PORTS & set(ports(item)):
            if trusted == [gateway]:
                notes.append(f"{name}: reads PROXY from {gateway} already")
            else:
                notes.append(f"{name}: read PROXY from {gateway} (now {trusted or 'off'})")
                calls.append(
                    (
                        "x:NetworkListener/set",
                        {"update": {item["id"]: {"overrideProxyTrustedNetworks": {gateway: True}}}},
                    )
                )
        else:
            notes.append(f"{name}: no PROXY{' - WARNING: trusts ' + str(trusted) if trusted else ''}")

    system = api.call("x:SystemSettings/get", {"ids": ["singleton"]}).get("list") or [{}]
    global_trusted = sorted(system[0].get("proxyTrustedNetworks") or {})
    if global_trusted:
        notes.append(
            f"WARNING global proxyTrustedNetworks is {global_trusted}: every listener expects PROXY from it"
        )
    else:
        notes.append("global proxyTrustedNetworks: empty, kept empty")

    allowed = {item.get("address"): item for item in api.get_all("x:AllowedIp")}
    for address, reason in (
        ("127.0.0.1", "Loopback"),
        (gateway, "Docker gateway: Aird JMAP on 443 and outlook_proxy.py, which sends PROXY"),
    ):
        if address in allowed:
            notes.append(f"never-block {address}: present")
        else:
            notes.append(f"never-block {address}: add")
            calls.append(("x:AllowedIp/set", {"create": {"new": {"address": address, "reason": reason}}}))
    for address in REMOVE_ALLOWED:
        if address in allowed:
            notes.append(f"never-block {address}: remove")
            calls.append(("x:AllowedIp/set", {"destroy": [allowed[address]["id"]]}))
    for address in sorted(set(allowed) - {"127.0.0.1", gateway, *REMOVE_ALLOWED}):
        notes.append(f"never-block {address}: present, left alone")

    tracers = api.get_all("x:Tracer")
    console = [t for t in tracers if t.get("@type") == "Stdout"]
    if console:
        t = console[0]
        notes.append(
            f"stdout tracer {t['id']}: enable={t.get('enable')} level={t.get('level')} "
            f"{t.get('eventsPolicy')} {sorted(t.get('events') or {})}, left alone"
        )
    else:
        notes.append(f"stdout tracer: add, logging {', '.join(LOG_EVENTS)}")
        calls.append(
            (
                "x:Tracer/set",
                {
                    "create": {
                        "new": {
                            "@type": "Stdout",
                            "enable": True,
                            "level": "debug",
                            "eventsPolicy": "include",
                            "events": {event: True for event in LOG_EVENTS},
                            "ansi": False,
                            "multiline": False,
                            "buffered": False,
                            "lossy": False,
                        }
                    }
                },
            )
        )
    return notes, calls


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="make the changes")
    mode.add_argument("--undo", action="store_true", help="stop reading PROXY on 993 and 465")
    parser.add_argument("--env", type=Path, default=ENV, help=f"env file with the token (default {ENV})")
    parser.add_argument("--gateway", default=GATEWAY, help=f"address the proxy arrives from (default {GATEWAY})")
    parser.add_argument("--backup", type=Path, help="first save the current settings to this new file")
    args = parser.parse_args()

    env = load_env(args.env)
    if not env.get("AIRD_STALWART_URL") or not env.get("AIRD_STALWART_TOKEN"):
        sys.exit(f"Set AIRD_STALWART_URL and AIRD_STALWART_TOKEN in {args.env}")
    api = Api(env["AIRD_STALWART_URL"], env["AIRD_STALWART_TOKEN"])

    if args.backup:
        backup(api, args.backup)
    if args.undo:
        calls = undo(api)
    else:
        notes, calls = plan(api, args.gateway)
        for note in notes:
            print(note)
    if not calls:
        print("Nothing to change.")
        return
    if not (args.apply or args.undo):
        print(f"{len(calls)} change(s). Run again with --apply to make them.")
        return
    for method, arguments in calls:
        api.call(method, arguments)
    print(f"Applied {len(calls)} change(s).")
    print("Next: sudo docker restart stalwart && sudo systemctl restart outlook-mail-proxy")


if __name__ == "__main__":
    main()
