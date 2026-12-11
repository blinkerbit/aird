"""Checking and normalising what owners and guests send.

Every function here raises :class:`Invalid` with a short ``field: problem``
detail; handlers turn it into ``400 {"error": "bad_request", "detail": ...}``.
Text that may reach an email header or an iCalendar line is reduced to one
line without control characters (see :func:`one_line`).
"""

from __future__ import annotations

import re
import secrets
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date
from typing import Any

from aird.next.booking import timeutil
from aird.next.booking.availability import Schedule, SlotRules, Window

WEEKDAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
LOCATION_KINDS = ("meet", "phone", "in_person", "custom")
QUESTION_KINDS = ("text", "textarea", "phone", "choice")
RESERVED_SLUGS = frozenset(
    {
        "manage", "confirm", "my", "api", "static", "admin", "new", "edit", "pages",
        "types", "help", "settings", "booking", "book", "login", "logout", "assets",
    }
)

MAX_TITLE = 120
MAX_DESCRIPTION = 2000
MAX_WINDOWS_PER_DAY = 8
MAX_EXCEPTIONS = 366
MAX_QUESTIONS = 10
MAX_OPTIONS = 20
MAX_LOCATION_DETAIL = 500
MAX_GUEST_NAME = 100
MAX_EMAIL = 254
MAX_ANSWER = {"text": 300, "textarea": 2000, "phone": 40, "choice": 100}

DEFAULT_WEEKLY: dict[str, list[dict[str, str]]] = {
    day: ([{"start": "09:00", "end": "17:00"}] if day not in ("sat", "sun") else []) for day in WEEKDAYS
}

_SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$")
_QUESTION_ID = re.compile(r"^[a-z0-9_]{1,32}$")
_CALENDAR_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
# Deliberately narrow: ASCII, one @, no quotes, spaces, commas or angle brackets,
# so the address can never carry a second recipient or a header.
_EMAIL = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?=.{1,253}$)"
    r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)
_PHONE = re.compile(r"^[0-9+()\-. ]{3,40}$")


class Invalid(ValueError):
    def __init__(self, field: str, problem: str) -> None:
        super().__init__(f"{field}: {problem}")
        self.field = field
        self.problem = problem

    @property
    def detail(self) -> str:
        return f"{self.field}: {self.problem}"


# --- text ------------------------------------------------------------------


def _strip_controls(text: str, *, keep_newlines: bool) -> str:
    out = []
    for ch in text:
        if keep_newlines and ch == "\n":
            out.append(ch)
            continue
        category = unicodedata.category(ch)
        if category in ("Cc", "Cf", "Zl", "Zp", "Cs", "Co", "Cn"):
            out.append(" " if category in ("Cc", "Zl", "Zp") else "")
            continue
        out.append(ch)
    return "".join(out)


def one_line(value: object, limit: int) -> str:
    """One line of text: no control or format characters, spaces collapsed, at most *limit* characters."""
    text = unicodedata.normalize("NFC", str(value or ""))
    text = _strip_controls(text, keep_newlines=False)
    text = " ".join(text.split())
    return text[:limit].strip()


def multi_line(value: object, limit: int) -> str:
    """Text with line breaks kept (CR LF becomes LF), other control characters removed."""
    text = unicodedata.normalize("NFC", str(value or "")).replace("\r\n", "\n").replace("\r", "\n")
    text = _strip_controls(text, keep_newlines=True)
    lines = [" ".join(line.split()) for line in text.split("\n")]
    joined = "\n".join(lines).strip()
    while "\n\n\n" in joined:
        joined = joined.replace("\n\n\n", "\n\n")
    return joined[:limit].strip()


def _text(data: Mapping[str, Any], key: str, limit: int, *, required: bool, multiline: bool = False) -> str:
    raw = data.get(key)
    if raw is None:
        if required:
            raise Invalid(key, "required")
        return ""
    if not isinstance(raw, str):
        raise Invalid(key, "must be text")
    if len(raw) > limit * 2 + 100:
        raise Invalid(key, "too long")
    text = multi_line(raw, limit) if multiline else one_line(raw, limit)
    if required and not text:
        raise Invalid(key, "required")
    return text


def _bool(data: Mapping[str, Any], key: str, default: bool) -> bool:
    raw = data.get(key, default)
    if not isinstance(raw, bool):
        raise Invalid(key, "must be true or false")
    return raw


def _int(data: Mapping[str, Any], key: str, default: int, low: int, high: int) -> int:
    raw = data.get(key, default)
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise Invalid(key, "must be a whole number")
    if not low <= raw <= high:
        raise Invalid(key, f"must be from {low} to {high}")
    return raw


def slug(value: object, field: str = "slug") -> str:
    if not isinstance(value, str):
        raise Invalid(field, "must be text")
    text = value.strip().lower()
    if not _SLUG.match(text):
        raise Invalid(field, "use 1-48 lowercase letters, digits and dashes")
    if text in RESERVED_SLUGS:
        raise Invalid(field, "reserved")
    return text


def random_slug() -> str:
    return secrets.token_hex(5)


def email_address(value: object, field: str = "email") -> str:
    if not isinstance(value, str):
        raise Invalid(field, "required")
    text = value.strip()
    if len(text) > MAX_EMAIL or not _EMAIL.match(text):
        raise Invalid(field, "not a valid email address")
    local, domain = text.rsplit("@", 1)
    return f"{local}@{domain.lower()}"


def time_zone(value: object, field: str = "timeZone") -> str:
    """The zone's current IANA name; an old name (``Asia/Calcutta``) gives the new one."""
    name = timeutil.zone_name(value)
    if name is None:
        raise Invalid(field, "not a known time zone")
    return name


# --- availability -------------------------------------------------------------


def _windows(value: object, field: str) -> tuple[Window, ...]:
    if not isinstance(value, list):
        raise Invalid(field, "must be a list")
    if len(value) > MAX_WINDOWS_PER_DAY:
        raise Invalid(field, f"at most {MAX_WINDOWS_PER_DAY} ranges")
    windows: list[Window] = []
    for index, item in enumerate(value):
        if not isinstance(item, Mapping):
            raise Invalid(f"{field}[{index}]", "must be {start, end}")
        start = timeutil.parse_clock(item.get("start"))
        end = timeutil.parse_clock(item.get("end"))
        if start is None or end is None or start >= 1440:
            raise Invalid(f"{field}[{index}]", "times are HH:MM")
        if end <= start:
            raise Invalid(f"{field}[{index}]", "end must be after start")
        windows.append((start, end))
    windows.sort()
    for before, after in zip(windows, windows[1:]):
        if after[0] < before[1]:
            raise Invalid(field, "ranges overlap")
    return tuple(windows)


def weekly(value: object) -> tuple[tuple[Window, ...], ...]:
    if not isinstance(value, Mapping):
        raise Invalid("weekly", "must be an object of weekdays")
    unknown = set(value) - set(WEEKDAYS)
    if unknown:
        raise Invalid("weekly", f"unknown day {sorted(unknown)[0]!r}")
    return tuple(_windows(value.get(day, []), f"weekly.{day}") for day in WEEKDAYS)


def exceptions(value: object) -> dict[date, tuple[Window, ...]]:
    if not isinstance(value, list):
        raise Invalid("exceptions", "must be a list")
    if len(value) > MAX_EXCEPTIONS:
        raise Invalid("exceptions", f"at most {MAX_EXCEPTIONS} dates")
    out: dict[date, tuple[Window, ...]] = {}
    for index, item in enumerate(value):
        field = f"exceptions[{index}]"
        if not isinstance(item, Mapping):
            raise Invalid(field, "must be {date, intervals}")
        day = timeutil.parse_date(item.get("date"))
        if day is None:
            raise Invalid(f"{field}.date", "must be YYYY-MM-DD")
        if day in out:
            raise Invalid(f"{field}.date", "listed twice")
        out[day] = _windows(item.get("intervals", []), f"{field}.intervals")
    return out


def windows_json(windows: tuple[Window, ...]) -> list[dict[str, str]]:
    return [{"start": timeutil.clock(start), "end": timeutil.clock(end)} for start, end in windows]


def weekly_json(value: tuple[tuple[Window, ...], ...]) -> dict[str, list[dict[str, str]]]:
    return {day: windows_json(value[index]) for index, day in enumerate(WEEKDAYS)}


def exceptions_json(value: Mapping[date, tuple[Window, ...]]) -> list[dict[str, Any]]:
    return [{"date": day.isoformat(), "intervals": windows_json(value[day])} for day in sorted(value)]


def schedule(time_zone_name: str, weekly_value: Any, exceptions_value: Any) -> Schedule:
    tz = timeutil.zone(time_zone_name)
    if tz is None:
        raise Invalid("timeZone", "not a known time zone")
    return Schedule(zone=tz, weekly=weekly(weekly_value), exceptions=exceptions(exceptions_value))


# --- meeting types ------------------------------------------------------------


def location(value: object) -> dict[str, str]:
    if value is None:
        return {"kind": "meet", "detail": ""}
    if not isinstance(value, Mapping):
        raise Invalid("location", "must be {kind, detail}")
    kind = value.get("kind")
    if kind not in LOCATION_KINDS:
        raise Invalid("location.kind", f"one of {', '.join(LOCATION_KINDS)}")
    detail = _text(value, "detail", MAX_LOCATION_DETAIL, required=kind in ("in_person", "custom"))
    if kind == "meet":
        detail = ""
    if kind == "phone" and detail and not _PHONE.match(detail):
        raise Invalid("location.detail", "not a phone number")
    return {"kind": str(kind), "detail": detail}


def questions(value: object) -> list[dict[str, Any]]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise Invalid("questions", "must be a list")
    if len(value) > MAX_QUESTIONS:
        raise Invalid("questions", f"at most {MAX_QUESTIONS}")
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, item in enumerate(value):
        field = f"questions[{index}]"
        if not isinstance(item, Mapping):
            raise Invalid(field, "must be an object")
        qid = item.get("id") or f"q{secrets.token_hex(3)}"
        if not isinstance(qid, str) or not _QUESTION_ID.match(qid) or qid in seen or qid in ("name", "email"):
            raise Invalid(f"{field}.id", "use 1-32 lowercase letters, digits and _; unique")
        seen.add(qid)
        kind = item.get("kind", "text")
        if kind not in QUESTION_KINDS:
            raise Invalid(f"{field}.kind", f"one of {', '.join(QUESTION_KINDS)}")
        label = _text(item, "label", 200, required=True)
        required = _bool(item, "required", False)
        options: list[str] = []
        if kind == "choice":
            raw = item.get("options")
            if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_OPTIONS:
                raise Invalid(f"{field}.options", f"1-{MAX_OPTIONS} options")
            for option in raw:
                text = one_line(option, 100) if isinstance(option, str) else ""
                if not text or text in options:
                    raise Invalid(f"{field}.options", "options are unique, non-empty text")
                options.append(text)
        question: dict[str, Any] = {"id": qid, "label": label, "kind": kind, "required": required}
        if kind == "choice":
            question["options"] = options
        out.append(question)
    return out


@dataclass(frozen=True)
class TypeFields:
    """A meeting type's settings, as stored."""

    title: str
    description: str
    slug: str
    duration: int
    buffer_before: int
    buffer_after: int
    min_notice: int
    horizon_days: int
    step: int
    daily_cap: int
    location: dict[str, str]
    questions: list[dict[str, Any]]
    secret: bool
    active: bool
    position: int
    #: Approve first: each booking waits for the host to approve or decline it.
    require_approval: bool = False

    def rules(self) -> SlotRules:
        return SlotRules(
            duration=self.duration,
            step=self.step,
            buffer_before=self.buffer_before,
            buffer_after=self.buffer_after,
            min_notice=self.min_notice,
            horizon_days=self.horizon_days,
            daily_cap=self.daily_cap,
        )


def default_step(duration: int) -> int:
    return duration if duration <= 30 else 30


def type_fields(data: Mapping[str, Any], current: TypeFields | None = None) -> TypeFields:
    """A whole meeting type from *data*, on top of *current* for a partial update."""
    base: dict[str, Any] = dict(current.__dict__) if current else {}

    def pick(key: str, field: str, parse: Any) -> Any:
        if key in data:
            return parse()
        if field in base:
            return base[field]
        return parse()

    title = pick("title", "title", lambda: _text(data, "title", MAX_TITLE, required=True))
    description = pick(
        "description", "description", lambda: _text(data, "description", MAX_DESCRIPTION, required=False, multiline=True)
    )
    duration = pick("durationMinutes", "duration", lambda: _int(data, "durationMinutes", 30, 5, 720))
    secret = pick("secret", "secret", lambda: _bool(data, "secret", False))
    if "slug" in data and data.get("slug") not in (None, ""):
        slug_value = slug(data.get("slug"))
    elif "slug" in base:
        slug_value = base["slug"]
    else:
        slug_value = random_slug() if secret else ""
    return TypeFields(
        title=title,
        description=description,
        slug=slug_value,
        duration=duration,
        buffer_before=pick("bufferBeforeMinutes", "buffer_before", lambda: _int(data, "bufferBeforeMinutes", 0, 0, 240)),
        buffer_after=pick("bufferAfterMinutes", "buffer_after", lambda: _int(data, "bufferAfterMinutes", 0, 0, 240)),
        min_notice=pick("minNoticeMinutes", "min_notice", lambda: _int(data, "minNoticeMinutes", 240, 0, 60 * 24 * 60)),
        horizon_days=pick("horizonDays", "horizon_days", lambda: _int(data, "horizonDays", 60, 1, 365)),
        step=pick("slotStepMinutes", "step", lambda: _int(data, "slotStepMinutes", default_step(duration), 5, 720)),
        daily_cap=pick("dailyCap", "daily_cap", lambda: _int(data, "dailyCap", 0, 0, 100)),
        location=pick("location", "location", lambda: location(data.get("location"))),
        questions=pick("questions", "questions", lambda: questions(data.get("questions"))),
        secret=secret,
        active=pick("active", "active", lambda: _bool(data, "active", True)),
        position=pick("position", "position", lambda: _int(data, "position", 0, 0, 1000)),
        require_approval=pick("requireApproval", "require_approval", lambda: _bool(data, "requireApproval", False)),
    )


# --- pages --------------------------------------------------------------------


@dataclass(frozen=True)
class PageFields:
    title: str
    description: str
    slug: str
    time_zone: str
    weekly: tuple[tuple[Window, ...], ...]
    exceptions: dict[date, tuple[Window, ...]]
    require_confirmation: bool
    active: bool
    calendar_id: str | None


def page_fields(data: Mapping[str, Any], current: PageFields | None = None, *, default_slug: str = "") -> PageFields:
    base: dict[str, Any] = dict(current.__dict__) if current else {}

    def pick(key: str, field: str, parse: Any) -> Any:
        if key in data:
            return parse()
        if field in base:
            return base[field]
        return parse()

    def calendar() -> str | None:
        raw = data.get("calendarId")
        if raw in (None, ""):
            return None
        if not isinstance(raw, str) or not _CALENDAR_ID.match(raw):
            raise Invalid("calendarId", "not a calendar id")
        return raw

    def page_slug() -> str:
        raw = data.get("slug")
        if raw in (None, ""):
            if default_slug:
                return default_slug
            raise Invalid("slug", "required")
        return slug(raw)

    return PageFields(
        title=pick("title", "title", lambda: _text(data, "title", MAX_TITLE, required=True)),
        description=pick(
            "description", "description",
            lambda: _text(data, "description", MAX_DESCRIPTION, required=False, multiline=True),
        ),
        slug=pick("slug", "slug", page_slug),
        time_zone=pick("timeZone", "time_zone", lambda: time_zone(data.get("timeZone"))),
        weekly=pick("weekly", "weekly", lambda: weekly(data.get("weekly", DEFAULT_WEEKLY))),
        exceptions=pick("exceptions", "exceptions", lambda: exceptions(data.get("exceptions", []))),
        require_confirmation=pick(
            "requireEmailConfirmation", "require_confirmation", lambda: _bool(data, "requireEmailConfirmation", False)
        ),
        active=pick("active", "active", lambda: _bool(data, "active", True)),
        calendar_id=pick("calendarId", "calendar_id", calendar),
    )


# --- the guest's form ---------------------------------------------------------


@dataclass(frozen=True)
class GuestForm:
    start: Any
    name: str
    email: str
    time_zone: str
    answers: list[dict[str, str]]
    phone: str


def guest_form(data: Mapping[str, Any], questions_value: list[dict[str, Any]], *, needs_phone: bool) -> GuestForm:
    if data.get("website"):
        # A field people never see; only form-filling bots set it.
        raise Invalid("form", "rejected")
    start = timeutil.parse_iso(data.get("start"))
    if start is None:
        raise Invalid("start", "must be a time such as 2026-12-15T04:30:00Z")
    name = _text(data, "name", MAX_GUEST_NAME, required=True)
    email = email_address(data.get("email"))
    zone_name = time_zone(data.get("timeZone"))
    phone = ""
    if needs_phone:
        phone = _text(data, "phone", 40, required=True)
        if not _PHONE.match(phone):
            raise Invalid("phone", "not a phone number")
    raw_answers = data.get("answers") or {}
    if not isinstance(raw_answers, Mapping):
        raise Invalid("answers", "must be an object")
    known = {q["id"] for q in questions_value}
    unknown = set(raw_answers) - known
    if unknown:
        raise Invalid("answers", f"unknown question {sorted(unknown)[0]!r}")
    answers: list[dict[str, str]] = []
    for question in questions_value:
        qid, kind = question["id"], question["kind"]
        raw = raw_answers.get(qid)
        if raw is None or raw == "":
            if question.get("required"):
                raise Invalid(f"answers.{qid}", "required")
            continue
        if not isinstance(raw, str):
            raise Invalid(f"answers.{qid}", "must be text")
        limit = MAX_ANSWER[kind]
        if len(raw) > limit * 2 + 100:
            raise Invalid(f"answers.{qid}", "too long")
        value = multi_line(raw, limit) if kind == "textarea" else one_line(raw, limit)
        if kind == "phone" and not _PHONE.match(value):
            raise Invalid(f"answers.{qid}", "not a phone number")
        if kind == "choice" and value not in question.get("options", []):
            raise Invalid(f"answers.{qid}", "not one of the options")
        if question.get("required") and not value:
            raise Invalid(f"answers.{qid}", "required")
        if value:
            answers.append({"id": qid, "label": question["label"], "value": value})
    return GuestForm(start=start, name=name, email=email, time_zone=zone_name, answers=answers, phone=phone)
