"""Contract data shared by the server and the web app.

``wire.schema.json`` holds the JSON wire formats (TypeScript types are
generated from it into ``web/src/contracts``). ``gateway_allowlist.json`` lists
the JMAP methods the mail gateway may forward. Both ship inside the package so
the server can read them without the ``web/`` tree.
"""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

_HERE = Path(__file__).resolve().parent


@lru_cache(maxsize=None)
def wire_schema() -> dict:
    return json.loads((_HERE / "wire.schema.json").read_text(encoding="utf-8"))


@lru_cache(maxsize=None)
def gateway_allowlist() -> dict:
    return json.loads((_HERE / "gateway_allowlist.json").read_text(encoding="utf-8"))


def allowed_jmap_methods() -> frozenset[str]:
    """Methods the gateway forwards, minus anything on the always-refused list."""
    data = gateway_allowlist()
    refused = set(data["alwaysRefused"]["methods"])
    return frozenset(m for m in data["allowed"] if m not in refused)


def definition(name: str) -> dict:
    """A schema for one definition, with the shared definitions attached for $ref."""
    schema = wire_schema()
    if name not in schema["definitions"]:
        raise KeyError(name)
    return {
        "$schema": schema["$schema"],
        "definitions": schema["definitions"],
        "$ref": f"#/definitions/{name}",
    }
