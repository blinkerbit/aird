"""The JSON formats of /api/account/* and /api/admin/*.

They live beside the code (``aird/next/account/wire.json`` and
``aird/next/admin/wire.json``) rather than in the shared
``aird/next/contracts/wire.schema.json``, whose foundation owners fold them in
later; until then the web app's types for them are written by hand in each
section's ``api.ts``. The tests check every reply against them.
"""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

_FILES = (
    Path(__file__).resolve().parent / "wire.json",
    Path(__file__).resolve().parent.parent / "admin" / "wire.json",
)


@lru_cache(maxsize=None)
def definitions() -> dict:
    """Every definition: the shared contracts first, then account's and admin's."""
    from aird.next.contracts import wire_schema

    found = dict(wire_schema()["definitions"])
    for path in _FILES:
        if path.is_file():
            found.update(json.loads(path.read_text(encoding="utf-8"))["definitions"])
    return found


def definition(name: str) -> dict:
    """A schema for one definition, with the others attached for ``$ref``."""
    every = definitions()
    if name not in every:
        raise KeyError(name)
    return {"$schema": "http://json-schema.org/draft-07/schema#", "definitions": every, "$ref": f"#/definitions/{name}"}
