"""Parts of one upload recorded by several worker processes at once."""

from __future__ import annotations

import multiprocessing
import sqlite3

from aird.db.ranged_uploads import add_range, create_session, get_session
from aird.db.schema import init_db

CHUNK = 1000
PARTS = 8


def _record(path: str, part: int, barrier, out) -> None:
    conn = sqlite3.connect(path)
    barrier.wait()
    _stored, _ranges, finish = add_range(conn, "s1", part * CHUNK, (part + 1) * CHUNK - 1)
    out.put(finish)
    conn.close()


def test_every_part_counts_and_one_worker_finishes(tmp_path):
    path = str(tmp_path / "aird.sqlite3")
    conn = sqlite3.connect(path)
    init_db(conn)
    conn.execute("PRAGMA journal_mode=WAL")
    create_session(
        conn, session_id="s1", username="ana", upload_dir="", filename="big.bin",
        temp_path=str(tmp_path / "t"), total_size=CHUNK * PARTS,
    )
    ctx = multiprocessing.get_context("spawn")
    barrier = ctx.Barrier(PARTS)
    out = ctx.Queue()
    workers = [ctx.Process(target=_record, args=(path, part, barrier, out)) for part in range(PARTS)]
    for worker in workers:
        worker.start()
    finishes = [out.get(timeout=60) for _ in workers]
    for worker in workers:
        worker.join(timeout=60)
    assert finishes.count(True) == 1
    assert get_session(conn, "s1") is None


def test_a_missing_part_leaves_the_session_waiting(tmp_path):
    conn = sqlite3.connect(str(tmp_path / "aird.sqlite3"))
    init_db(conn)
    create_session(
        conn, session_id="s2", username="ana", upload_dir="", filename="big.bin",
        temp_path=str(tmp_path / "t"), total_size=CHUNK * 2,
    )
    _stored, ranges, finish = add_range(conn, "s2", 0, CHUNK - 1)
    assert not finish
    assert get_session(conn, "s2")["ranges"] == ranges
    assert add_range(conn, "nope", 0, 1) == (None, [], False)
