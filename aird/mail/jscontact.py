"""JSContact photo fields Bulwark reads from a contact card."""

from __future__ import annotations

PHOTO_ID = "aird"
CONTACTS_CAP = "urn:ietf:params:jmap:contacts"


def photo_entry(uri: str, media_type: str) -> dict:
    return {"kind": "photo", "uri": uri, "mediaType": media_type, "pref": 0}


def media_with_photo(existing: dict | None, uri: str, media_type: str) -> dict:
    """Put the Aird portrait at pref 0 so it wins over an older photo."""
    media: dict = {}
    if isinstance(existing, dict):
        for key, item in existing.items():
            if not isinstance(item, dict):
                continue
            copied = dict(item)
            if key != PHOTO_ID and copied.get("kind") == "photo" and _pref(copied) <= 0:
                copied["pref"] = 1
            media[key] = copied
    media[PHOTO_ID] = photo_entry(uri, media_type)
    return media


def card_create(book_id: str, address: str, name: str, uri: str, media_type: str) -> dict:
    label = (name or address).strip() or address
    return {
        "@type": "Card",
        "version": "1.0",
        "uid": f"aird:{address.strip().lower()}",
        "addressBookIds": {book_id: True},
        "name": {"full": label},
        "emails": {"main": {"address": address}},
        "media": media_with_photo(None, uri, media_type),
    }


def card_has_email(card: dict, address: str) -> bool:
    want = (address or "").strip().lower()
    if not want:
        return False
    emails = card.get("emails") or {}
    values = emails.values() if isinstance(emails, dict) else emails if isinstance(emails, list) else []
    for item in values:
        if isinstance(item, dict):
            found = str(item.get("address") or "")
        else:
            found = str(item or "")
        if found.strip().lower() == want:
            return True
    return False


def default_address_book(books: list[dict]) -> str:
    writable = []
    for book in books:
        rights = book.get("myRights") if isinstance(book, dict) else None
        if isinstance(rights, dict) and rights.get("mayWrite") is False:
            continue
        if isinstance(book, dict):
            writable.append(book)
    pool = writable or [book for book in books if isinstance(book, dict)]
    for book in pool:
        if book.get("isDefault") and book.get("id"):
            return str(book["id"])
    for book in pool:
        if book.get("id"):
            return str(book["id"])
    return ""


def _pref(item: dict) -> int:
    raw = item.get("pref")
    try:
        return int(raw) if raw is not None else 1
    except (TypeError, ValueError):
        return 1
