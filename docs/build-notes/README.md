# Build notes

How the bigger features were built and shipped. Nothing here is needed to contribute; the plans and contracts in [docs/](../README.md) are the reference. These notes say where things ended up and why, and code comments point at them.

| Notes | What |
|---|---|
| [e2ee-builders.md](e2ee-builders.md) | Who built which part of end-to-end encryption |
| `e2ee-built-A.md` … `e2ee-built-I.md` | Each builder's report: [A](e2ee-built-A.md) server keys, [B](e2ee-built-B.md) web crypto library, [C](e2ee-built-C.md) key screens, [D](e2ee-built-D.md) chat, [E](e2ee-built-E.md) lists, polls and search, [F](e2ee-built-F.md) Encrypted storage, [G](e2ee-built-G.md) notifications, references, tags, blinks and meetings, [H](e2ee-built-H.md) calls, [I](e2ee-built-I.md) stored mail |
| [e2ee-integration.md](e2ee-integration.md) | What was joined up across sections, and what was left open |
| [e2ee-staging.md](e2ee-staging.md) | The staging run: what was tried, what broke, what was fixed |
| [references-builders.md](references-builders.md) | What the references builders built |
| [cutover-ledger.md](cutover-ledger.md) | What changed, on purpose, when the web app replaced the first UI, section by section |
| [planner-built-B.md](planner-built-B.md) | Planner builder B: task calendar entries, feed reset, poll kinds, quorum, reminders and events (server) |
| [planner-built-A.md](planner-built-A.md) | Planner builder A: task fields, roles, comments, My tasks, Planner notifications, digest and overdue jobs (server) |
| [planner-built-D.md](planner-built-D.md) | Planner builder D: calendar to-dos, feed reset, poll kinds, ranked and time polls, chat card buttons, digest settings (web) |
| [planner-built-C.md](planner-built-C.md) | Planner builder C: the Planner section, My tasks, Decisions, templates, Lists task fields, views, comments, words read as typed (web) |
| [planner-staging.md](planner-staging.md) | The Planner on staging: each scenario on desktop and phone, the bugs found and fixed, the re-sync, what couldn't be tried |
| [planner-built-chat-digest-narrow.md](planner-built-chat-digest-narrow.md) | The Planner after staging: tasks sent to chats as line cards, the HTML digest email, a narrow Planner tile |
