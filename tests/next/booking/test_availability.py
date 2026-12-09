"""Which start times a meeting type offers: hours, step, notice, horizon, buffers, caps, exceptions, DST."""

from __future__ import annotations

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from aird.next.booking import availability
from aird.next.booking.availability import Busy, Held, Intervals, Schedule, SlotRules
from aird.next.booking.timeutil import UTC, local_day_start

KOLKATA = ZoneInfo("Asia/Kolkata")
NEW_YORK = ZoneInfo("America/New_York")
NOW = datetime(2026, 12, 9, 3, 0, tzinfo=UTC)  # Wednesday 08:30 in Kolkata
THU = date(2026, 12, 10)
FRI = date(2026, 12, 11)
SAT = date(2026, 12, 12)


def utc(text: str) -> datetime:
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def ist(day: date, clock: str) -> datetime:
    hours, minutes = (int(part) for part in clock.split(":"))
    return datetime(day.year, day.month, day.day, hours, minutes, tzinfo=KOLKATA).astimezone(UTC)


def weekdays(start: int = 9 * 60, end: int = 17 * 60, tz: ZoneInfo = KOLKATA, exceptions=None) -> Schedule:
    day = ((start, end),)
    return Schedule(zone=tz, weekly=(day, day, day, day, day, (), ()), exceptions=exceptions or {})


def offered(schedule, rules, *, busy=None, now=NOW, day=None, days=1, taken=None):
    tz = schedule.zone
    first = day or now.astimezone(tz).date()
    return availability.offered(
        schedule,
        rules,
        busy or Busy.build([], []),
        now=now,
        start=local_day_start(first, tz),
        end=local_day_start(first + timedelta(days=days), tz),
        taken_per_day=taken,
    )


def local_clocks(slots, tz=KOLKATA):
    return [s.astimezone(tz).strftime("%H:%M") for s in slots]


def test_weekly_hours_at_the_step():
    slots = offered(weekdays(), SlotRules(duration=30, step=30), day=THU)
    assert len(slots) == 16
    assert slots[0] == utc("2026-12-10T03:30:00Z") and slots[-1] == utc("2026-12-10T11:00:00Z")
    assert all(s.tzinfo is not None and s.utcoffset() == timedelta(0) for s in slots)


def test_a_slot_ends_inside_its_window():
    slots = offered(weekdays(), SlotRules(duration=45, step=30), day=THU)
    assert local_clocks(slots)[-1] == "16:00"
    assert len(slots) == 15


def test_minimum_notice():
    slots = offered(weekdays(), SlotRules(duration=30, step=30, min_notice=240))
    assert local_clocks(slots)[0] == "12:30"  # now 08:30 plus four hours
    assert len(slots) == 9


def test_horizon_counts_days_in_the_page_zone():
    rules = SlotRules(duration=30, step=30, horizon_days=2)
    slots = offered(weekdays(), rules, days=7)
    days = {s.astimezone(KOLKATA).date() for s in slots}
    assert days == {date(2026, 12, 9), THU}


def test_weekends_and_date_exceptions():
    schedule = weekdays(exceptions={THU: (), SAT: ((10 * 60, 12 * 60),)})
    rules = SlotRules(duration=30, step=30)
    assert offered(schedule, rules, day=THU) == []
    assert local_clocks(offered(schedule, rules, day=SAT)) == ["10:00", "10:30", "11:00", "11:30"]
    assert offered(schedule, rules, day=date(2026, 12, 13)) == []


def test_buffers_keep_room_around_calendar_meetings():
    busy = Busy.build([(ist(THU, "10:00"), ist(THU, "10:30"))], [])
    rules = SlotRules(duration=30, step=15, buffer_before=15)
    clocks = local_clocks(offered(weekdays(), rules, busy=busy, day=THU))
    assert "09:30" in clocks  # its buffer ends as the meeting starts
    for taken in ("09:45", "10:00", "10:15", "10:30"):
        assert taken not in clocks
    assert "10:45" in clocks


def test_buffers_of_held_bookings_are_kept_free():
    held = Held(ist(THU, "12:00"), ist(THU, "12:30"), ist(THU, "12:00"), ist(THU, "13:00"))  # 30 min after
    clocks = local_clocks(offered(weekdays(), SlotRules(duration=30, step=30), busy=Busy.build([], [held]), day=THU))
    assert "12:00" not in clocks and "12:30" not in clocks
    assert "11:30" in clocks and "13:00" in clocks


def test_daily_cap():
    rules = SlotRules(duration=30, step=30, daily_cap=2)
    slots = offered(weekdays(), rules, day=THU, days=2, taken={THU: 2})
    assert {s.astimezone(KOLKATA).date() for s in slots} == {FRI}


def test_hours_until_midnight():
    late = ((22 * 60, 24 * 60),)
    schedule = Schedule(zone=KOLKATA, weekly=(late,) * 7)
    assert local_clocks(offered(schedule, SlotRules(duration=30, step=30), day=THU)) == ["22:00", "22:30", "23:00", "23:30"]


def test_spring_forward_skips_times_that_do_not_exist():
    sunday = ((60, 240),)  # 01:00-04:00 local; 02:00-03:00 does not exist on 2027-03-14
    schedule = Schedule(zone=NEW_YORK, weekly=((), (), (), (), (), (), sunday))
    slots = offered(
        schedule, SlotRules(duration=30, step=30, horizon_days=30), now=utc("2027-03-10T12:00:00Z"), day=date(2027, 3, 14)
    )
    assert slots == [utc("2027-03-14T06:00:00Z"), utc("2027-03-14T06:30:00Z"), utc("2027-03-14T07:00:00Z"), utc("2027-03-14T07:30:00Z")]


def test_fall_back_offers_each_wall_clock_time_once():
    sunday = ((0, 180),)  # 00:00-03:00 local; 01:00-02:00 happens twice on 2027-11-07
    schedule = Schedule(zone=NEW_YORK, weekly=((), (), (), (), (), (), sunday))
    slots = offered(
        schedule, SlotRules(duration=60, step=60, horizon_days=30), now=utc("2027-11-01T12:00:00Z"), day=date(2027, 11, 7)
    )
    assert slots == [utc("2027-11-07T04:00:00Z"), utc("2027-11-07T05:00:00Z"), utc("2027-11-07T07:00:00Z")]


def test_is_offered_only_on_the_step():
    rules = SlotRules(duration=30, step=30)
    assert availability.is_offered(weekdays(), rules, Busy.build([], []), now=NOW, slot=ist(THU, "09:30"))
    assert not availability.is_offered(weekdays(), rules, Busy.build([], []), now=NOW, slot=ist(THU, "09:10"))
    assert not availability.is_offered(weekdays(), rules, Busy.build([], []), now=NOW, slot=ist(THU, "08:30"))


def test_slots_are_grouped_by_the_guests_date():
    slots = [ist(THU, "09:00"), ist(THU, "16:00")]
    grouped = availability.by_day(slots, ZoneInfo("America/Los_Angeles"))
    assert [(day.isoformat(), len(items)) for day, items in grouped] == [("2026-12-09", 1), ("2026-12-10", 1)]


def test_intervals_merge_and_touching_does_not_overlap():
    a, b, c = utc("2026-12-10T03:00:00Z"), utc("2026-12-10T04:00:00Z"), utc("2026-12-10T05:00:00Z")
    merged = Intervals([(a, b), (b, c), (a, a)])
    assert len(merged) == 1
    assert not merged.overlaps(c, c + timedelta(hours=1))
    assert not merged.overlaps(a - timedelta(hours=1), a)
    assert merged.overlaps(b, b + timedelta(minutes=1))
