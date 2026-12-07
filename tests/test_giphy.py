"""GIPHY catalog records stay on GIPHY hosts."""

from __future__ import annotations

import pytest

from aird.plugins.chat.giphy import GiphyError, fetch_gif, record_from_api, sanitize_stored, search


def _row(**overrides):
    row = {
        "id": "abc123",
        "title": "cat blink",
        "url": "https://giphy.com/gifs/abc123",
        "images": {
            "fixed_width": {
                "url": "https://media.giphy.com/media/abc123/200w.gif",
                "width": "200",
                "height": "100",
            },
            "fixed_width_small": {
                "url": "https://media2.giphy.com/media/abc123/100w.gif",
                "width": "100",
                "height": "50",
            },
        },
    }
    row.update(overrides)
    return row


def test_record_keeps_giphy_cdn():
    rec = record_from_api(_row())
    assert rec["url"] == "https://media.giphy.com/media/abc123/200w.gif"
    assert rec["preview"].startswith("https://media2.giphy.com/")
    assert rec["page"] == "https://giphy.com/gifs/abc123"
    assert rec["width"] == 200


def test_record_rejects_foreign_host():
    row = _row()
    row["images"]["fixed_width"]["url"] = "https://evil.example/a.gif"
    assert record_from_api(row) is None
    assert sanitize_stored({"id": "abc123", "url": "http://media.giphy.com/a.gif"}) is None
    assert sanitize_stored({"id": "abc123", "url": "https://user:pass@media.giphy.com/a.gif"}) is None


def test_search_trending_when_query_empty(monkeypatch):
    monkeypatch.setenv("GIPHY_API_KEY", "secret-key")
    seen = {}

    def fake_get(url):
        seen["url"] = url
        return {"data": [_row()], "pagination": {"count": 1, "total_count": 1}}

    monkeypatch.setattr("aird.plugins.chat.giphy._get_json", fake_get)
    out = search("  ", 0)
    assert "/trending?" in seen["url"]
    assert "api_key=secret-key" in seen["url"]
    assert "rating=pg-13" in seen["url"]
    assert out["next"] is None
    assert out["results"][0]["id"] == "abc123"


def test_search_requires_key(monkeypatch):
    monkeypatch.delenv("GIPHY_API_KEY", raising=False)
    with pytest.raises(GiphyError) as exc:
        search("cat", 0)
    assert exc.value.status == 503


def test_fetch_gif_uses_id(monkeypatch):
    monkeypatch.setenv("GIPHY_API_KEY", "k")
    seen = {}

    def fake_get(url):
        seen["url"] = url
        return {"data": _row()}

    monkeypatch.setattr("aird.plugins.chat.giphy._get_json", fake_get)
    rec = fetch_gif("abc123")
    assert "/abc123?" in seen["url"]
    assert rec["title"] == "cat blink"


def test_fetch_gif_rejects_bad_id():
    with pytest.raises(GiphyError) as exc:
        fetch_gif("../etc")
    assert exc.value.status == 400


def test_forward_keeps_giphy_record():
    from aird.plugins.chat.handlers import _forward_target_meta

    rec = record_from_api(_row())
    meta, encrypted = _forward_target_meta(
        {
            "id": "m1",
            "sender_username": "alice",
            "metadata": {"giphy": rec, "url": "https://evil.example/a.gif"},
        },
        "conv",
        None,
    )
    assert encrypted is False
    assert meta["giphy"]["id"] == "abc123"
    assert meta["giphy"]["url"].startswith("https://media.giphy.com/")
    assert "evil.example" not in str(meta)
    assert meta["forwarded_from"]["source_conversation_id"] == "conv"
