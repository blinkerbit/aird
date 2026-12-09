"""Worker-0 jobs: flags, the staging guard, scheduling."""

from __future__ import annotations

import types

import pytest

from aird.next import flags, jobs, register
from aird.next.core import staging


@pytest.fixture
def flags_on(monkeypatch):
    on: set[str] = set()
    monkeypatch.setattr(flags, "enabled", lambda name: name in on)
    return on


class FakeLoop:
    def __init__(self):
        self.later: list[tuple[float, object, tuple]] = []
        self.callbacks: list = []

    def call_later(self, delay, fn, *args):
        self.later.append((delay, fn, args))

    def add_callback(self, fn):
        self.callbacks.append(fn)


def test_job_settings_are_checked():
    with pytest.raises(ValueError):
        jobs.Job("x", "next_timers", 0.5, lambda: None)
    with pytest.raises(ValueError):
        jobs.Job("x", "next_timers", 10, lambda: None, jitter=0.9)


async def test_runs_only_while_its_flag_is_on(flags_on):
    calls = []
    job = jobs.Job("t", "next_timers", 10, lambda: calls.append(1))
    assert await jobs.run_once(job) is False
    flags_on.add("next_timers")
    assert await jobs.run_once(job) is True
    assert calls == [1]


async def test_async_jobs_are_awaited(flags_on):
    flags_on.add("next_timers")
    done = []

    async def work():
        done.append(True)

    assert await jobs.run_once(jobs.Job("a", "next_timers", 10, work))
    assert done == [True]


@pytest.mark.parametrize(
    ("url", "allowed"),
    [
        ("http://127.0.0.1:28501", True),
        ("http://[::1]:28999", True),
        ("http://localhost:28501", False),
        ("http://127.0.0.1:8080", False),
        ("http://172.19.0.1:28501", False),
        ("https://mail.example.com", False),
        ("", False),
    ],
)
def test_staging_guard(monkeypatch, url, allowed):
    monkeypatch.setenv("AIRD_STAGING", "1")
    assert staging.stalwart_allowed(url) is allowed
    monkeypatch.delenv("AIRD_STAGING")
    assert staging.stalwart_allowed(url) is True


async def test_stalwart_jobs_respect_the_staging_guard(flags_on, monkeypatch):
    import aird.mail.settings as mail_settings

    flags_on.add("mail_live")
    calls = []
    job = jobs.Job("bridge", "mail_live", 10, lambda: calls.append(1), uses_stalwart=True)
    monkeypatch.setenv("AIRD_STAGING", "1")
    monkeypatch.setattr(mail_settings, "stalwart_url", lambda: "https://mail.example.com")
    assert await jobs.run_once(job) is False
    monkeypatch.setattr(mail_settings, "stalwart_url", lambda: "http://127.0.0.1:28501")
    assert await jobs.run_once(job) is True
    assert calls == [1]


def test_start_schedules_each_job_once(monkeypatch):
    job = jobs.Job("one", "next_timers", 60, lambda: None, first_delay_s=5, jitter=0)
    twin = jobs.Job("one", "next_timers", 60, lambda: None)
    fake = types.SimpleNamespace(__name__="aird.next.fake", jobs=lambda: [job, twin])
    monkeypatch.setattr(register, "discover", lambda **_: [fake])
    loop = FakeLoop()
    assert jobs.start_worker0_jobs(loop) == ["one"]
    assert len(loop.later) == 1 and loop.later[0][0] == 5


async def test_a_failing_run_is_logged_and_rescheduled(flags_on, caplog):
    flags_on.add("next_timers")

    def fail():
        raise RuntimeError("boom")

    job = jobs.Job("fails", "next_timers", 30, fail, jitter=0)
    loop = FakeLoop()
    jobs._start_tick(loop, job)
    await loop.callbacks[0]()
    assert "aird.next job fails failed" in caplog.text
    assert [delay for delay, _, _ in loop.later] == [30]
