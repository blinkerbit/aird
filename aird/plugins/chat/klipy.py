"""KLIPY catalog search. The API key stays on the server."""

from __future__ import annotations

import hashlib
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

_API = "https://api.klipy.com/api/v1"
_LIMIT = 24
_MAX_BYTES = 4_000_000
_MAX_PAGE = 20
_SLUG = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,78}[A-Za-z0-9])?$")
_MEDIA_HOST = re.compile(r"^static\d*\.klipy\.com$", re.I)
#: The same hosts as a CSP source (it has no pattern for static, static2, …).
MEDIA_ORIGINS = "https://*.klipy.com"
_PAGE_HOSTS = frozenset({"klipy.com", "www.klipy.com"})


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


class KlipyError(Exception):
    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


def api_key() -> str:
    return (os.environ.get("KLIPY_API_KEY") or "").strip()


def _query(value: str) -> str:
    text = "".join(ch for ch in str(value or "") if ch.isprintable())
    return " ".join(text.split())[:50]


def _page_index(offset) -> int:
    try:
        number = int(offset)
    except (TypeError, ValueError):
        number = 0
    page = max(0, number) // _LIMIT + 1
    return min(page, _MAX_PAGE)


def _customer(value: str) -> str:
    raw = str(value or "aird").encode()
    return hashlib.sha256(raw).hexdigest()[:32]


def _dim(value) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    return number if 0 < number <= 4096 else 0


def _https_media(url: str) -> str:
    text = str(url or "").strip()
    try:
        parsed = urllib.parse.urlparse(text)
    except ValueError:
        return ""
    if parsed.scheme != "https" or parsed.username or parsed.password:
        return ""
    host = (parsed.hostname or "").lower()
    if not _MEDIA_HOST.fullmatch(host):
        return ""
    return text


def _page(url: str, slug: str) -> str:
    fallback = f"https://klipy.com/gifs/{slug}" if slug else "https://klipy.com/"
    text = str(url or "").strip()
    try:
        parsed = urllib.parse.urlparse(text)
    except ValueError:
        return fallback
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "https" and not parsed.username and host in _PAGE_HOSTS:
        return text
    return fallback


def sanitize_stored(raw) -> dict | None:
    """Keep a stored GIF record only when its media URLs are on KLIPY."""
    if not isinstance(raw, dict):
        return None
    slug = str(raw.get("id") or raw.get("slug") or "")
    if not _SLUG.fullmatch(slug):
        return None
    url = _https_media(str(raw.get("url") or ""))
    if not url:
        return None
    preview = _https_media(str(raw.get("preview") or "")) or url
    title = " ".join(str(raw.get("title") or "").split())[:120]
    return {
        "id": slug,
        "title": title,
        "preview": preview,
        "url": url,
        "width": _dim(raw.get("width")),
        "height": _dim(raw.get("height")),
        "page": _page(str(raw.get("page") or ""), slug),
    }


def _gif_file(files: dict, *sizes: str) -> dict:
    if not isinstance(files, dict):
        return {}
    for size in sizes:
        block = files.get(size)
        if isinstance(block, dict) and isinstance(block.get("gif"), dict):
            return block["gif"]
    return {}


def record_from_api(row: dict) -> dict | None:
    if not isinstance(row, dict):
        return None
    gif = _gif_file(row.get("file") or {}, "md", "hd", "sm", "xs")
    preview = _gif_file(row.get("file") or {}, "sm", "xs", "md") or gif
    return sanitize_stored(
        {
            "slug": row.get("slug"),
            "title": row.get("title"),
            "preview": preview.get("url"),
            "url": gif.get("url"),
            "width": gif.get("width"),
            "height": gif.get("height"),
        }
    )


def _http_message(code: int) -> str:
    if code == 404:
        return "GIF not found"
    if code == 429:
        return "KLIPY rate limit"
    if code == 400:
        return "KLIPY rejected the search"
    return "KLIPY request failed"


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
        raise KlipyError(_http_message(exc.code), status) from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise KlipyError("KLIPY is unreachable", 502) from exc
    if status >= 300:
        raise KlipyError("KLIPY request failed", 502)
    if len(raw) > _MAX_BYTES:
        raise KlipyError("KLIPY response was too large", 502)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise KlipyError("KLIPY response was not JSON", 502) from exc
    if not isinstance(data, dict):
        raise KlipyError("KLIPY response was not JSON", 502)
    if data.get("result") is False:
        raise KlipyError("KLIPY rejected the search", 502)
    return data


def _rows(data: dict) -> tuple[list, bool]:
    body = data.get("data") if isinstance(data.get("data"), dict) else {}
    rows = body.get("data") if isinstance(body.get("data"), list) else []
    return rows, bool(body.get("has_next"))


def _results(data: dict, page: int) -> dict:
    rows, more = _rows(data)
    items = []
    for row in rows:
        record = record_from_api(row)
        if record:
            items.append(record)
    if not items:
        more = False
    return {"results": items, "next": page * _LIMIT if more else None}


def search(query: str, offset: int = 0, customer_id: str = "") -> dict:
    key = api_key()
    if not key:
        raise KlipyError("KLIPY is not configured", 503)
    page = _page_index(offset)
    text = _query(query)
    params = {
        "page": page,
        "per_page": _LIMIT,
        "customer_id": _customer(customer_id),
        "locale": "us",
        "content_filter": "medium",
    }
    path = "trending"
    if text:
        params["q"] = text
        path = "search"
    url = f"{_API}/{urllib.parse.quote(key, safe='')}/gifs/{path}?{urllib.parse.urlencode(params)}"
    return _results(_get_json(url), page)


def fetch_gif(slug: str) -> dict:
    slug = str(slug or "").strip()
    if not _SLUG.fullmatch(slug):
        raise KlipyError("Unknown GIF", 400)
    key = api_key()
    if not key:
        raise KlipyError("KLIPY is not configured", 503)
    params = urllib.parse.urlencode({"slugs": slug})
    data = _get_json(f"{_API}/{urllib.parse.quote(key, safe='')}/gifs/items?{params}")
    rows, _more = _rows(data)
    record = record_from_api(rows[0]) if rows else None
    if not record:
        raise KlipyError("GIF not found", 404)
    return record
