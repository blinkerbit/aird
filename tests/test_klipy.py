"""KLIPY catalog records stay on KLIPY hosts."""

from __future__ import annotations

import pytest

from aird.plugins.chat.klipy import KlipyError, fetch_gif, record_from_api, sanitize_stored, search


def _row(**overrides):
    row = {
        "id": 8041071659142944,
        "slug": "hello-hi-662",
        "title": "Hello",
        "file": {
            "md": {
                "gif": {
                    "url": "https://static.klipy.com/ii/abc/md.gif",
                    "width": 498,
                    "height": 280,
                }
            },
            "sm": {
                "gif": {
                    "url": "https://static2.klipy.com/ii/abc/sm.gif",
                    "width": 220,
                    "height": 120,
                }
            },
        },
    }
    row.update(overrides)
    return row


def _payload(*rows, has_next=False):
    return {"result": True, "data": {"data": list(rows), "has_next": has_next, "current_page": 1}}


def test_record_keeps_klipy_cdn():
    rec = record_from_api(_row())
    assert rec["id"] == "hello-hi-662"
    assert rec["url"] == "https://static.klipy.com/ii/abc/md.gif"
    assert rec["preview"].startswith("https://static2.klipy.com/")
    assert rec["page"] == "https://klipy.com/gifs/hello-hi-662"
    assert rec["width"] == 498


def test_record_rejects_foreign_host():
    row = _row()
    row["file"]["md"]["gif"]["url"] = "https://evil.example/a.gif"
    row["file"]["sm"]["gif"]["url"] = "https://evil.example/a.gif"
    assert record_from_api(row) is None
    assert sanitize_stored({"id": "hello-hi-662", "url": "http://static.klipy.com/a.gif"}) is None
    assert sanitize_stored({"id": "hello-hi-662", "url": "https://user:pass@static.klipy.com/a.gif"}) is None


def test_search_trending_when_query_empty(monkeypatch):
    monkeypatch.setenv("KLIPY_API_KEY", "secret-key")
    seen = {}

    def fake_get(url):
        seen["url"] = url
        return _payload(_row())

    monkeypatch.setattr("aird.plugins.chat.klipy._get_json", fake_get)
    out = search("  ", 0, "alice")
    assert "/gifs/trending?" in seen["url"]
    assert "/secret-key/" in seen["url"]
    assert "content_filter=medium" in seen["url"]
    assert "q=" not in seen["url"]
    assert "alice" not in seen["url"]
    assert out["next"] is None
    assert out["results"][0]["id"] == "hello-hi-662"


def test_search_requires_key(monkeypatch):
    monkeypatch.delenv("KLIPY_API_KEY", raising=False)
    with pytest.raises(KlipyError) as exc:
        search("cat", 0)
    assert exc.value.status == 503


def test_fetch_gif_uses_slug(monkeypatch):
    monkeypatch.setenv("KLIPY_API_KEY", "k")
    seen = {}

    def fake_get(url):
        seen["url"] = url
        return _payload(_row())

    monkeypatch.setattr("aird.plugins.chat.klipy._get_json", fake_get)
    rec = fetch_gif("hello-hi-662")
    assert "slugs=hello-hi-662" in seen["url"]
    assert rec["title"] == "Hello"


def test_fetch_gif_rejects_bad_id():
    with pytest.raises(KlipyError) as exc:
        fetch_gif("../etc")
    assert exc.value.status == 400


def test_forward_keeps_klipy_record():
    from aird.plugins.chat.handlers import _forward_target_meta

    rec = record_from_api(_row())
    meta, encrypted = _forward_target_meta(
        {
            "id": "m1",
            "sender_username": "alice",
            "metadata": {"klipy": rec, "url": "https://evil.example/a.gif"},
        },
        "conv",
        None,
    )
    assert encrypted is False
    assert meta["klipy"]["id"] == "hello-hi-662"
    assert meta["klipy"]["url"].startswith("https://static.klipy.com/")
    assert "evil.example" not in str(meta)
    assert "giphy" not in meta
    assert meta["forwarded_from"]["source_conversation_id"] == "conv"
