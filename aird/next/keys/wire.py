"""The byte-level conventions of docs/e2ee-format.md §0, in Python.

``canon(x)``
    Canonical JSON: ``json.dumps(x, sort_keys=True, separators=(",", ":"),
    ensure_ascii=False)``, hashed and signed as its UTF-8 bytes. This is the same
    text as the web's ``canon`` (keys sorted by UTF-16 code unit, no
    whitespace) for every object the server checks: their keys are ASCII, so
    code-point order and UTF-16 order agree, and Python's string escapes match
    ``JSON.stringify``'s (``\\"``, ``\\\\``, ``\\n``…, other control characters
    as lower-case ``\\u00xx``). :func:`check_canon` refuses what the two would
    write differently: fractions, numbers past 2^53, non-BMP keys and lone
    surrogates.
``L(label)``
    ``b"aird-e2ee/v1/" + label``.
``signed_message(label, obj)``
    ``L(label) || 0x00 || canon(obj)``, what a hybrid signature covers (§1.1).
``b64u`` / ``unb64u``
    Base64url without padding. ``unb64u`` refuses padding, other alphabets
    and non-canonical trailing bits.
``kid(pk)``
    ``b64u(SHA-256(pk)[0..16])``, the 22-character key id.

Test vector (also in tests/next/keys/test_wire.py and docs/build-notes/e2ee-built-A.md)::

    canon({"seq":1,"user":"asha","kind":"account","subject":"1",
           "body":"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU","prev":"","at":1766188800000})
    == '{"at":1766188800000,"body":"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU","kind":"account","prev":"","seq":1,"subject":"1","user":"asha"}'
    entry_hash(...) == "lwQi9HTYg93HBRl9qleBg8pfuRLJty9Rdit86qFASps"
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from typing import Any

PREFIX = b"aird-e2ee/v1/"
B64U_RE = re.compile(r"^[A-Za-z0-9_-]*$")
#: JavaScript's Number.MAX_SAFE_INTEGER: integers past it don't survive a round trip through the browser.
MAX_SAFE_INT = 2**53 - 1


class CanonError(ValueError):
    """A value that ``canon`` would write differently in Python and JavaScript."""


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(bytes(data)).rstrip(b"=").decode("ascii")


def unb64u(text: Any) -> bytes:
    """Decode base64url without padding; raises ValueError for anything else."""
    if not isinstance(text, str) or not B64U_RE.match(text) or len(text) % 4 == 1:
        raise ValueError("not b64u")
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (binascii.Error, ValueError):
        raise ValueError("not b64u") from None
    if b64u(raw) != text:
        raise ValueError("not canonical b64u")
    return raw


def label(name: str) -> bytes:
    """``L(name)``."""
    return PREFIX + name.encode("utf-8")


L = label


def check_canon(value: Any, *, depth: int = 0) -> None:
    """Refuse values whose canonical JSON would differ between Python and the web."""
    if depth > 32:
        raise CanonError("too deep")
    if value is None or isinstance(value, bool):
        return
    if isinstance(value, int):
        if abs(value) > MAX_SAFE_INT:
            raise CanonError("number too large")
        return
    if isinstance(value, float):
        raise CanonError("numbers must be integers")
    if isinstance(value, str):
        _check_text(value)
        return
    if isinstance(value, list):
        for item in value:
            check_canon(item, depth=depth + 1)
        return
    if isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str):
                raise CanonError("keys must be strings")
            _check_text(key)
            if any(ord(ch) > 0xFFFF for ch in key):
                raise CanonError("keys outside the BMP sort differently")
            check_canon(item, depth=depth + 1)
        return
    raise CanonError(f"cannot canon {type(value).__name__}")


def _check_text(text: str) -> None:
    if any(0xD800 <= ord(ch) <= 0xDFFF for ch in text):
        raise CanonError("lone surrogate")


def canon(value: Any) -> str:
    """Canonical JSON text (see the module docstring)."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def canon_bytes(value: Any) -> bytes:
    return canon(value).encode("utf-8")


def signed_message(name: str, value: Any) -> bytes:
    """``L(name) || 0x00 || canon(value)``: the bytes a hybrid or device signature covers."""
    return label(name) + b"\x00" + canon_bytes(value)


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def digest(value: Any) -> str:
    """``b64u(SHA-256(canon(value)))``: a key-log entry's ``body`` and an entry's ``hash``."""
    return b64u(sha256(canon_bytes(value)))


def kid(public_key: bytes) -> str:
    return b64u(sha256(public_key)[:16])


#: The fields of a key-log entry, in no particular order (canon sorts them).
LOG_FIELDS = ("seq", "user", "kind", "subject", "body", "prev", "at")
#: Optional fields: hashed only when present (not None), so entries without them keep their hashes.
LOG_OPTIONAL = ("why",)


def entry_hash(entry: dict[str, Any]) -> str:
    """The ``hash`` of a key-log entry: over :data:`LOG_FIELDS` plus any :data:`LOG_OPTIONAL` present, nothing else."""
    hashed = {name: entry[name] for name in LOG_FIELDS}
    for name in LOG_OPTIONAL:
        if entry.get(name) is not None:
            hashed[name] = entry[name]
    return digest(hashed)


#: docs/build-notes/e2ee-built-A.md's vector: this entry, its canon text and its hash.
LOG_VECTOR_ENTRY: dict[str, Any] = {
    "seq": 1,
    "user": "asha",
    "kind": "account",
    "subject": "1",
    "body": "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
    "prev": "",
    "at": 1766188800000,
}
LOG_VECTOR_CANON = (
    '{"at":1766188800000,"body":"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU","kind":"account",'
    '"prev":"","seq":1,"subject":"1","user":"asha"}'
)
LOG_VECTOR_HASH = "lwQi9HTYg93HBRl9qleBg8pfuRLJty9Rdit86qFASps"
