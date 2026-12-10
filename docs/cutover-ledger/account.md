# Cutover ledger: Profile, Admin and Help

Every break or loss this area's rebuild causes. The format is in
[../cutover-ledger.md](../cutover-ledger.md).

## Profile

### OneDrive browser panel leaves Profile
- **What changes:** the old Profile page had a OneDrive panel: an Azure client
  id and tenant, a device-code sign-in, browsing OneDrive and copying a folder
  into Files, with a choice on name clashes. The new Profile has none of it; it
  belongs with Files and is handed to the Files owner.
- **Who is affected:** people who copied folders from OneDrive through Profile.
- **Data:** not carried over. The client id, tenant and sign-in lived only in that
  browser's storage; nothing was on the server.
- **To port by hand:** enter the client id and tenant again wherever Files offers
  OneDrive.

### Chat key panel becomes Chat's own key backup
- **What changes:** Profile's chat key panel (back the key up to a OneDrive path,
  restore it) is gone. Password and security now opens Chat's key backup
  (`chat.key-backup`), the one Chat itself offers.
- **Who is affected:** people who backed up their chat key from Profile.
- **Data:** the key stays in the browser that has it. The OneDrive path typed into
  the old panel is not carried over.
- **To port by hand:** back the key up once more with Chat's key backup.

### Automatic tag colours switch is gone
- **What changes:** the old Profile's "colour tags automatically" switch is not in
  the new app; its tags have no automatic colours.
- **Who is affected:** people who turned it on.
- **Data:** not carried over (it was one browser's local setting).
- **To port by hand:** nothing.

### Profile no longer lists your apps, your shares or an account status
- **What changes:** three read-only lists left Profile. Your apps: the nav and the
  command bar show them. "Shared with me": Share lists what others shared with
  you. The old list also showed everyone's unrestricted shares, which Profile no
  longer repeats. The status badge always said "Active", so it is dropped.
- **Who is affected:** everyone who opened Profile to look these up.
- **Data:** nothing stored; the shares themselves are untouched.
- **To port by hand:** nothing.

### Changing your password signs out your other devices
- **What changes:** Profile's password change (`POST /api/account/password`) now
  ends every other session of yours, browsers and the Android app, and writes
  `password_change` to the audit log. After 5 wrong current passwords in 15
  minutes it asks you to wait. It no longer counts as a sign-in (the old form
  touched `last_login`). It only applies to local passwords. People who sign in
  with their Aird account (Authentik), as on example.net, change it there as before.
- **Who is affected:** people with a local Aird password, and their other signed-in
  devices. The Android app on another device has to sign in again; it gets a 401
  like an expired session, so it needs no update.
- **Data:** sessions are ended, nothing else changes.
- **To port by hand:** nothing.

### Aird's own mail app password is hidden
- **What changes:** the mail app password Aird uses for itself (named "Aird") is no
  longer listed and can't be revoked. Revoking it used to cut Aird off from your
  mailbox. A new app password can't take that name.
- **Who is affected:** people with an Aird mailbox; nobody loses access.
- **Data:** the password stays as it is.
- **To port by hand:** nothing.

### Sessions are named by a handle, not their id
- **What changes:** Where you're signed in uses `/api/account/sessions`, which names
  each session by an opaque handle. The old Profile showed and posted the raw
  session ids (`/api/sessions`). That endpoint is untouched, so nothing calling it
  breaks.
- **Who is affected:** nobody outside Aird uses it (aird-cli and Android don't).
- **Data:** nothing changes.
- **To port by hand:** nothing.

### Old Profile forms stop being used
- **What changes:** the new Profile talks JSON under `/api/account/*`. It never
  posts the old forms: `POST /profile` and its actions, `/profile/recovery-email`,
  `/profile/app-passwords` and `/profile/mail`. Those handlers stay for the old
  pages and can go when the old UI is deleted. They never answered GET (405). The
  new pages live at `/profile/security`, `/profile/mail-apps` and
  `/profile/mail-calendar`, addresses no old handler owns. A browser opening one
  before it has an Aird session goes through sign-in and comes back. Once a
  session exists, the old names open the new pages too.
- **Who is affected:** nobody outside Aird posts to them (aird-cli and Android don't).
- **Data:** the same tables as before (recovery email, app passwords, calendar
  copies, sessions).
- **To port by hand:** nothing.

## Help

### Signed-out people still get the old Help page
- **What changes:** `/help` is public, and the new Help needs sign-in, because it
  shows your own address and this server's mail settings from
  `/api/account/help`. So signed-out people still get the old Help page, which
  says "no webmail" and names old hosts, and the sign-in pages link to it. When the
  old UI is deleted, `/help` for signed-out people needs a page of its own: a
  public entry, or a short server-rendered page like the sign-in ones. Otherwise
  the sign-in pages' Help link breaks.
- **Who is affected:** people who can't sign in and look for help.
- **Data:** nothing stored.
- **To port by hand:** nothing; it is a step for the deletion of the old UI.

## Pages the server still renders

### Sign-in and error pages lose the theme corner and the moving background
- **What changes:** the sign-in, admin sign-in, forced password change, password
  reset, share token and error pages take the new app's stylesheet. They no longer
  have the theme picker in the corner or the animated background, and they don't
  load the old CSS and scripts (`css/app.css`, `js/theme.js`, `login-ui.js`,
  `webauthn.js`, `pwa.js`, `bg-canvas.js`). The saved theme (`aird_theme` cookie)
  still applies, and Appearance in Profile changes it. Fields, URLs and answers are
  the same: `GET /login` sets `_xsrf` and has the `name="_xsrf"` field, `POST /login`
  answers 302/303, and `/login?next=` and `/login?logged_out=1` work. The share
  token page keeps its cookie and session-storage format.
- **Who is affected:** everyone who signs in. aird-cli and the Android app need no
  update.
- **Data:** nothing stored.
- **To port by hand:** nothing.

## Admin

Recorded by the admin pages' rebuild below.
