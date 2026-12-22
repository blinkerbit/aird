# Meetings and call limits: plan

Status: proposal, waiting for approval (2026-12-19).

The rules borrow from Google Meet and Microsoft Teams, scaled down for a small
server:
- **Google Meet:** a call lasts at most 24 hours. Someone alone in a call is
  asked "Are you still there?" and leaves if they don't answer within 2
  minutes. A link stays alive while it's tied to a future calendar event.
- **Teams:** a call lasts at most 30 hours, and a "Meet now" link expires on
  its own.

## 1. Two kinds of meeting

| | Meet now | Scheduled |
|---|---|---|
| Made from | Meet → **New meeting** | Meet → **Schedule**, or **Add Aird Meet** in a calendar event |
| Calendar event | None | Yes. The event holds the link. |
| Link works | Until it has gone unused for 24 hours. Each call keeps it alive. | From when it's made until 6 hours after the event ends |
| Repeating | n/a | Until 6 hours after the last occurrence. A series with no end keeps its link while the event exists. |
| Moving it | n/a | Move the event in any calendar app (Aird, Outlook, phone) and the meeting follows within about 10 minutes |

Booked meetings (booking pages) follow the scheduled rule: 6 hours after the
meeting ends, instead of 48 hours today.

Meet now meetings stop putting a one-hour event into people's calendars, as
they do today. Copies already made are removed.

## 2. Limits on every call (meetings and chat calls)

- **24 hours at most per call.** A 10-minute warning comes first: "This call
  ends in 10 minutes. You can start it again." At 24 hours the server ends it
  for everyone. Anyone can start it again at once while the link still works.
  Chat calls can simply be made again.
- **Alone for an hour.** After 1 hour as the only person in a call:
  - The call asks "Are you still there?" with **Stay** and **Leave**.
  - No answer in 2 minutes means leaving the call.
  - **Stay** gives another hour.
- **Server backstop.** The server itself ends a call that has had one person
  for 65 minutes without a Stay. This covers frozen tabs, phones in a pocket
  and older apps.

## 3. Deleting and tidying

- **Organiser:**
  - Can **Delete** any of their meetings at any time: live, upcoming or past.
  - Deleting ends a running call for everyone, and deletes the meeting's chat
    (as today).
  - Deleting a scheduled meeting also deletes its calendar event. It asks
    first whether to tell the guests, as Calendar does.
  - Deleting the event in a calendar also deletes the meeting.
- **Everyone else:** **Remove from my list** hides a meeting for that person
  only.
- **Clear past meetings:** one confirm. It deletes your own past meetings and
  hides other people's.
- **End call for everyone:** for the organiser while a call is running. The
  link keeps working by the rules above. This replaces today's **End**, which
  also killed the link.
- **The list:**
  - It shows meetings you organise, are invited to, or have opened. Other
    people's public meetings no longer show in everyone's list.
  - Sections: **In a call now**, **Upcoming**, **Ready** (Meet now links still
    working) and **Past**.

## 4. What gets built

**Server:**
- Meeting rules: the kind of meeting, its expiry, hide, seen and clear past.
- A small LiveKit control client: list rooms and participants, remove a
  participant, close a room.
- A once-a-minute check on one worker:
  - enforces the 24-hour and alone limits;
  - records when calls start and end, which keeps Meet now links alive;
  - tells the people in a call by socket.
- Scheduled meetings make, move and delete their calendar event as the
  organiser, over the calendar connection bookings already use. Guests are
  invited through the calendar.
- A 10-minute check keeps each scheduled meeting in step with its event.
- Bookings use 6 hours.

**Web:**
- **Meet screen:**
  - New meeting (Meet now) and Schedule (title, time, guests);
  - list sections and the status line;
  - Delete on every meeting you organise, Remove from my list, and Clear past.
- **Call screen:** the 10-minute warning, the "Are you still there?" prompt,
  and a clear message when the server ends a call (24-hour limit, or alone).
- **Calendar editor:** an **Add Aird Meet** button that puts the link in the
  event. Deleting the event deletes the meeting.

## 5. Android app (brief for the app session)

A separate document will list the exact API and socket changes:
- the meeting list's new fields (kind, state, expiry, may delete) and the
  hide, clear past, delete with "tell guests", and end-call endpoints;
- schedule from the app (the server makes the calendar event, so the app
  needs no calendar code);
- in calls: the 10-minute warning, "Are you still there?" with a call to the
  server to stay, and how to tell why the server ended a call.

Old app versions keep working. They just get ended by the server's backstop
instead of seeing the prompt.

## 6. Not in this change

- **Outside guests** can't join without signing in to Aird. This is true
  today for links that bookings email to guests, and stays true.
- **Call encryption** is part of the on-hold end-to-end plan.
