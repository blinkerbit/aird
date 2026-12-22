# Aird docs

Start with the [README](../README.md), then [CONTRIBUTING.md](../CONTRIBUTING.md). The web app's rules are in [web/README.md](../web/README.md), and the staging kit is in [scripts/staging/README.md](../scripts/staging/README.md). A running server serves its API reference at `/api/docs`.

## Features: plan, contract, Android brief

Each newer feature has a plan (what people see, and why), a contract (routes, shapes, names), and a brief for the Android app. When a plan and its contract differ, the plan wins on behaviour and the contract wins on names and shapes.

| Feature | Plan | Contract | Android |
|---|---|---|---|
| End-to-end encryption | [e2ee-plan.md](e2ee-plan.md) | [e2ee-format.md](e2ee-format.md), [e2ee-api.md](e2ee-api.md) | [e2ee-android.md](e2ee-android.md) |
| Admin recovery for managed accounts | [e2ee-admin-recovery-plan.md](e2ee-admin-recovery-plan.md) | [e2ee-admin-recovery.md](e2ee-admin-recovery.md) | in [e2ee-android.md](e2ee-android.md) |
| Meetings and call limits | [meetings-plan.md](meetings-plan.md) | [meetings-api.md](meetings-api.md) | [meetings-android.md](meetings-android.md) |
| References (chips, peeks, `/r/` links) | [references-plan.md](references-plan.md) | [references-api.md](references-api.md) | [references-android.md](references-android.md) |
| Blinks, Notifications, list changes | [blinks-notifications-lists-plan.md](blinks-notifications-lists-plan.md) | [blinks-notifications-api.md](blinks-notifications-api.md) | [blinks-notifications-android.md](blinks-notifications-android.md) |
| Lists and polls in chats | [chat-list-access-plan.md](chat-list-access-plan.md) | [chat-list-access-api.md](chat-list-access-api.md) | [chat-list-access-android.md](chat-list-access-android.md) |
| Planner (tasks, My tasks, calendar to-dos, poll kinds) | [planner-release.md](planner-release.md) | [planner-api.md](planner-api.md) | [planner-android.md](planner-android.md) |

The web app's sections are listed item by item, each with the test that proves it, in [`web/features/*.yml`](../web/features).

## Pages, routes and rules

These were written for the first, server-rendered pages. The routes, handlers and rules they describe are what the web app talks to, but some still name templates that the web app has since replaced.

| Doc | What |
|---|---|
| [browse.md](browse.md) | Folder listing |
| [file-view.md](file-view.md) | Viewing, raw and streaming a file |
| [edit.md](edit.md) | The editor |
| [transfers.md](transfers.md) | Uploads and downloads, and their limits |
| [share.md](share.md), [shared-access.md](shared-access.md) | Share links, and opening them |
| [p2p.md](p2p.md) | P2P transfer |
| [super-search.md](super-search.md) | Super Search |
| [tagged-files.md](tagged-files.md) | The tagged view |
| [chat.md](chat.md), [calls.md](calls.md) | Chat, and calls through LiveKit |
| [login.md](login.md), [two-step-sign-in.md](two-step-sign-in.md), [profile.md](profile.md) | Sign-in, two-step sign-in, Profile |
| [error.md](error.md), [shared-ui.md](shared-ui.md) | Error pages, shared parts, CSP, themes |
| [input-validation.md](input-validation.md), [developer-ui-quality.md](developer-ui-quality.md) | Input rules; accessibility and lint |

## Admin

[admin-settings.md](admin-settings.md), [admin-users.md](admin-users.md), [admin-ldap.md](admin-ldap.md), [admin-audit.md](admin-audit.md), [admin-network-shares.md](admin-network-shares.md), [admin-tags.md](admin-tags.md), [admin-policies.md](admin-policies.md), [admin-user-attributes.md](admin-user-attributes.md). Attribute-based access control: [abac.md](abac.md).

## Running a server

- [deploy/README.md](../deploy/README.md): examples for LiveKit, Stalwart mail, Authentik and Caddy.
- [calls.md](calls.md): LiveKit for calls.
- [wireguard-deploy.md](wireguard-deploy.md): a VPN and TLS layout.
- [gitea.md](gitea.md): Gitea behind nginx and Authentik.

## Build notes

[build-notes/](build-notes/README.md) keeps how the bigger features were built and shipped: builder briefs and reports, staging runs, and the ledger of what changed when the first UI was replaced. You don't need them to contribute, but they explain where things are and why.
