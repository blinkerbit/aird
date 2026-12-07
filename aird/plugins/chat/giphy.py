"""GIPHY catalog search. The API key stays on the server."""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

_API = "https://api.giphy.com/v1/gifs"
_LIMIT = 24
_MAX_BYTES = 1_000_000
_MAX_OFFSET = 200
_ID = re.compile(r"^[A-Za-z0-9]{1,64}$")
_MEDIA_HOST = re.compile(r"^(?:i|media\d*)\.giphy\.com$", re.I)
_PAGE_HOSTS = frozenset({"giphy.com", "www.giphy.com"})


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


class GiphyError(Exception):
    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


def api_key() -> str:
    return (os.environ.get("GIPHY_API_KEY") or "").strip()


def _query(value: str) -> str:
    text = "".join(ch for ch in str(value or "") if ch.isprintable())
    return " ".join(text.split())[:50]


def _offset(value) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    return max(0, min(number, _MAX_OFFSET))


def _dim(value) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    return number if 0 < number <= 4096 else 0


def _https_media(url: str) -> str:
    try:
        parsed = urllib.parse.urlparse(str(url or ""))
    except ValueError:
        return ""
    if parsed.scheme != "https" or parsed.username or parsed.password:
        return ""
    host = (parsed.hostname or "").lower()
    if not _MEDIA_HOST.fullmatch(host):
        return ""
    return urllib.parse.urlunparse(parsed)


def _page(url: str, gif_id: str) -> str:
    fallback = f"https://giphy.com/gifs/{gif_id}" if gif_id else "https://giphy.com/"
    try:
        parsed = urllib.parse.urlparse(str(url or ""))
    except ValueError:
        return fallback
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "https" and not parsed.username and host in _PAGE_HOSTS:
        return urllib.parse.urlunparse(parsed)
    return fallback


def sanitize_stored(raw) -> dict | None:
    """Keep a stored GIF record only when its media URLs are on GIPHY."""
    if not isinstance(raw, dict):
        return None
    gif_id = str(raw.get("id") or "")
    if not _ID.fullmatch(gif_id):
        return None
    url = _https_media(str(raw.get("url") or ""))
    if not url:
        return None
    preview = _https_media(str(raw.get("preview") or "")) or url
    title = " ".join(str(raw.get("title") or "").split())[:120]
    return {
        "id": gif_id,
        "title": title,
        "preview": preview,
        "url": url,
        "width": _dim(raw.get("width")),
        "height": _dim(raw.get("height")),
        "page": _page(str(raw.get("page") or ""), gif_id),
    }


def record_from_api(row: dict) -> dict | None:
    if not isinstance(row, dict):
        return None
    images = row.get("images") if isinstance(row.get("images"), dict) else {}
    display = images.get("fixed_width") or images.get("downsized") or images.get("original") or {}
    preview = images.get("fixed_width_small") or images.get("fixed_height_small") or display
    if not isinstance(display, dict):
        display = {}
    if not isinstance(preview, dict):
        preview = display
    return sanitize_stored(
        {
            "id": row.get("id"),
            "title": row.get("title"),
            "preview": preview.get("url"),
            "url": display.get("url"),
            "width": display.get("width"),
            "height": display.get("height"),
            "page": row.get("url"),
        }
    )


def _http_message(code: int) -> str:
    if code == 404:
        return "GIF not found"
    if code == 429:
        return "GIPHY rate limit"
    if code == 400:
        return "GIPHY rejected the search"
    return "GIPHY request failed"


def _get_json(url: str) -> dict:
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "Aird"},
        method="GET",
    )
    try:
        with _OPENER.open(req, timeout=8) as resp:
            raw = resp.read(_MAX_BYTES + 1)
            status = int(getattr(resp, "status", 200) or 200)
    except urllib.error.HTTPError as exc:
        status = exc.code if exc.code in (400, 404, 429) else 502
        raise GiphyError(_http_message(exc.code), status) from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise GiphyError("GIPHY is unreachable", 502) from exc
    if status >= 300:
        raise GiphyError("GIPHY request failed", 502)
    if len(raw) > _MAX_BYTES:
        raise GiphyError("GIPHY response was too large", 502)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise GiphyError("GIPHY response was not JSON", 502) from exc
    if not isinstance(data, dict):
        raise GiphyError("GIPHY response was not JSON", 502)
    return data


def _results(data: dict, offset: int) -> dict:
    items = []
    for row in data.get("data") or []:
        record = record_from_api(row)
        if record:
            items.append(record)
    pagination = data.get("pagination") if isinstance(data.get("pagination"), dict) else {}
    try:
        total = int(pagination.get("total_count"))
    except (TypeError, ValueError):
        total = None
    count = len(items)
    next_offset = offset + count
    if not count:
        more = False
    elif total is None:
        more = count >= _LIMIT
    else:
        more = next_offset < total
    return {"results": items, "next": next_offset if more else None}


def search(query: str, offset: int = 0) -> dict:
    key = api_key()
    if not key:
        raise GiphyError("GIPHY is not configured", 503)
    start = _offset(offset)
    text = _query(query)
    params = {
        "api_key": key,
        "limit": _LIMIT,
        "offset": start,
        "rating": "pg-13",
    }
    path = "trending"
    if text:
        params["q"] = text
        path = "search"
    url = f"{_API}/{path}?{urllib.parse.urlencode(params)}"
    return _results(_get_json(url), start)


def fetch_gif(gif_id: str) -> dict:
    gif_id = str(gif_id or "").strip()
    if not _ID.fullmatch(gif_id):
        raise GiphyError("Unknown GIF", 400)
    key = api_key()
    if not key:
        raise GiphyError("GIPHY is not configured", 503)
    params = urllib.parse.urlencode({"api_key": key, "rating": "pg-13"})
    data = _get_json(f"{_API}/{urllib.parse.quote(gif_id)}?{params}")
    record = record_from_api(data.get("data") or {})
    if not record:
        raise GiphyError("GIF not found", 404)
    return record
