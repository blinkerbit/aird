"""Write one event onto a CalDAV collection."""

from __future__ import annotations

import logging
import re

import requests

logger = logging.getLogger(__name__)

_PROPFIND = """<?xml version="1.0" encoding="UTF-8"?>
<d:propfind xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:current-user-principal/>
    <cal:calendar-home-set/>
    <d:resourcetype/>
    <cal:supported-calendar-component-set/>
  </d:prop>
</d:propfind>
"""

_homes: dict[str, str] = {}


def _hrefs(xml: str, local: str) -> list[str]:
    pattern = (
        rf"<(?:[\w.-]+:)?{local}\b[^>]*>.*?<(?:[\w.-]+:)?href\b[^>]*>"
        rf"([^<]+)</(?:[\w.-]+:)?href>"
    )
    return [item.strip() for item in re.findall(pattern, xml or "", flags=re.I | re.S)]


def _propfind(url: str, auth: tuple[str, str], depth: str, verify: bool = True) -> str:
    response = requests.request(
        "PROPFIND",
        url,
        data=_PROPFIND.encode(),
        auth=auth,
        headers={"Depth": depth, "Content-Type": "application/xml"},
        timeout=20,
        allow_redirects=True,
        verify=verify,
    )
    response.raise_for_status()
    return response.text or ""


def _absolute(base: str, href: str) -> str:
    if href.startswith("http://") or href.startswith("https://"):
        return href
    root = base.rstrip("/")
    if href.startswith("/"):
        parts = requests.utils.urlparse(base)
        return f"{parts.scheme}://{parts.netloc}{href}"
    return root + "/" + href.lstrip("/")


def calendar_collection(base: str, username: str, password: str, verify: bool = True) -> str | None:
    key = f"{base}|{username}|{int(verify)}"
    cached = _homes.get(key)
    if cached:
        return cached
    auth = (username, password)
    origin = base.rstrip("/")
    try:
        xml = _propfind(origin + "/.well-known/caldav", auth, "0", verify)
    except requests.RequestException:
        logger.warning("CalDAV discovery failed for %s", username)
        return None
    homes = _hrefs(xml, "calendar-home-set")
    if not homes:
        principals = _hrefs(xml, "current-user-principal")
        if principals:
            try:
                xml = _propfind(_absolute(origin, principals[0]), auth, "0", verify)
                homes = _hrefs(xml, "calendar-home-set")
            except requests.RequestException:
                homes = []
    if not homes:
        logger.warning("CalDAV home was not found for %s", username)
        return None
    home = _absolute(origin, homes[0])
    try:
        listing = _propfind(home, auth, "1", verify)
    except requests.RequestException:
        logger.warning("CalDAV calendar list failed for %s", username)
        return None
    chosen = ""
    fallback = ""
    for block in re.split(r"<(?:[\w.-]+:)?response\b", listing, flags=re.I):
        if "vevent" not in block.lower():
            continue
        match = re.search(
            r"<(?:[\w.-]+:)?href\b[^>]*>([^<]+)</(?:[\w.-]+:)?href>",
            block,
            flags=re.I,
        )
        if not match:
            continue
        candidate = _absolute(origin, match.group(1).strip())
        if candidate.rstrip("/") == home.rstrip("/"):
            continue
        fallback = fallback or candidate
        if candidate.rstrip("/").endswith("/default"):
            chosen = candidate
            break
    chosen = chosen or fallback or home
    if not chosen:
        return None
    if not chosen.endswith("/"):
        chosen += "/"
    _homes[key] = chosen
    return chosen


def put_event(
    collection: str,
    username: str,
    password: str,
    object_name: str,
    ics: str,
    verify: bool = True,
) -> bool:
    url = collection.rstrip("/") + "/" + object_name
    try:
        response = requests.put(
            url,
            data=ics.encode(),
            auth=(username, password),
            headers={"Content-Type": "text/calendar; charset=utf-8"},
            timeout=20,
            verify=verify,
        )
    except requests.RequestException:
        logger.warning("CalDAV put failed for %s", object_name)
        return False
    if response.status_code not in (200, 201, 204):
        logger.warning("CalDAV put %s returned %s", object_name, response.status_code)
        return False
    return True


def delete_event(
    collection: str,
    username: str,
    password: str,
    object_name: str,
    verify: bool = True,
) -> None:
    url = collection.rstrip("/") + "/" + object_name
    try:
        requests.delete(url, auth=(username, password), timeout=20, verify=verify)
    except requests.RequestException:
        logger.warning("CalDAV delete failed for %s", object_name)


def object_name(uid: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", uid)
    return safe + ".ics"
