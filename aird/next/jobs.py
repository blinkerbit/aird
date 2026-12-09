"""Background work of the ``aird/next`` packages, run on worker 0 only.

A package's ``jobs()`` returns :class:`Job` objects. Each job runs every
``interval_s`` seconds (spread by ``jitter`` so jobs do not line up), but only
while its flag is on; the flag is checked on every run, so turning it on or off
at run time takes effect without a restart. A run never overlaps the previous
one: the next run is scheduled when the current one ends.

Long-lived work (such as the mail live bridge) is written as a reconcile step:
each run starts what should be running and stops what should not.

Jobs with ``uses_stalwart=True`` also pass the staging guard
(:func:`aird.next.core.staging.stalwart_allowed`) before each run.
"""

from __future__ import annotations

import inspect
import logging
import random
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from aird.next import flags, register
from aird.next.core import staging

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Job:
    name: str
    flag: str
    interval_s: float
    run: Callable[[], Awaitable[None] | None]
    first_delay_s: float = 30.0
    jitter: float = 0.1
    uses_stalwart: bool = False

    def __post_init__(self) -> None:
        if self.interval_s < 1:
            raise ValueError(f"job {self.name}: interval_s must be at least 1")
        if not 0 <= self.jitter <= 0.5:
            raise ValueError(f"job {self.name}: jitter must be between 0 and 0.5")


def spread(seconds: float, jitter: float) -> float:
    return max(0.0, seconds + random.uniform(-seconds * jitter, seconds * jitter))


async def run_once(job: Job) -> bool:
    """Run *job* if its flag is on and the staging guard allows it. Returns whether it ran."""
    if not flags.enabled(job.flag):
        return False
    if job.uses_stalwart and not staging.stalwart_allowed():
        return False
    result = job.run()
    if inspect.isawaitable(result):
        await result
    return True


def _schedule(io_loop: Any, job: Job, delay: float) -> None:
    io_loop.call_later(delay, _start_tick, io_loop, job)


def _start_tick(io_loop: Any, job: Job) -> None:
    async def tick() -> None:
        try:
            await run_once(job)
        except Exception:
            logger.exception("aird.next job %s failed", job.name)
        finally:
            _schedule(io_loop, job, spread(job.interval_s, job.jitter))

    io_loop.add_callback(tick)


def start_worker0_jobs(io_loop: Any = None) -> list[str]:
    """Schedule every package's jobs. Called once, on worker 0, by ``main._run_http_server``."""
    if io_loop is None:
        import tornado.ioloop

        io_loop = tornado.ioloop.IOLoop.current()
    started: list[str] = []
    for module in register.discover():
        if not hasattr(module, "jobs"):
            continue
        try:
            jobs = list(module.jobs())
        except Exception:
            logger.exception("aird.next.%s: jobs() failed", register.package_name(module))
            continue
        for job in jobs:
            if job.name in started:
                logger.error("aird.next job name %s is used twice; second one skipped", job.name)
                continue
            started.append(job.name)
            _schedule(io_loop, job, spread(job.first_delay_s, job.jitter))
    if started:
        logger.info("aird.next jobs scheduled on worker 0: %s", ", ".join(started))
    return started
