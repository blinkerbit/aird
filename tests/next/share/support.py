"""Helpers for the share tests: a fresh database, wire checks, a test build of the web app."""

from __future__ import annotations

import json
import sqlite3
from functools import lru_cache
from typing import Any

try:
    import fastjsonschema
except ImportError:  # scripts/pytest-next.sh provides it
    fastjsonschema = None


def prepare_database(path: str) -> None:
    """Aird's tables, the received-file tags table and the P2P room tables, in a new file."""
    from aird.db import init_db
    from aird.mail.schema import ensure_mail_schema
    from aird.next.share import ensure_schema

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        init_db(conn)
        ensure_mail_schema(conn)
        ensure_schema(conn)
        conn.commit()
    finally:
        conn.close()


@lru_cache(maxsize=None)
def _validator(name: str):
    from aird.next import contracts

    return fastjsonschema.compile(contracts.definition(name))


def check_wire(name: str, data: Any) -> Any:
    """Validate *data* as wire definition *name* in aird/next/contracts/wire.schema.json; returns it."""
    if fastjsonschema is not None:
        _validator(name)(data)
    return data


def make_build(*, with_entry: bool = True) -> Any:
    """A web build with the Share section and, unless told otherwise, its guest entry."""
    from aird.next.shell import Build, PublicEntry, Section

    section = Section(id="share", plugin=None, staging=False, routes=("/share", "/p2p"), nav="/share")
    public = (PublicEntry(id="share", js="public-share.js", preload=("chunk-kit.js",)),) if with_entry else ()
    return Build(id="t1", app_js="app.js", app_css="app.css", preload=(), worker_js=None, sections=(section,), public=public)


def files_json(page: str) -> Any:
    """The files-json block, found the way aird-cli finds it (aird/cli/session.py)."""
    start = page.find('id="files-json"')
    if start < 0:
        return None
    gt = page.find(">", start)
    end = page.find("</script>", gt)
    return json.loads(page[gt + 1 : end].strip())


def block(page: str, element_id: str) -> Any:
    start = page.find(f'id="{element_id}"')
    if start < 0:
        return None
    gt = page.find(">", start)
    end = page.find("</script>", gt)
    return json.loads(page[gt + 1 : end])
