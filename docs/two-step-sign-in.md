# Two-step sign-in and the recovery email

Authentik owns passwords and authenticators. Its login flow
(`default-authentication-flow`) already asks for an authenticator code from
anyone who has one. Aird adds the screens, in Profile > Password and security.

## What people can do

- **Turn on two-step sign-in.** A walk-through:
  1. Pick Google Authenticator, Microsoft Authenticator or another app. Phones
     get a link to their own store; computers get QR codes for both stores.
  2. Confirm it's you (the password, or a code once two-step is on).
  3. Scan the QR code. On a phone there's an "Add to authenticator app" button
     (an `otpauth://` link) and the key to type in by hand.
  4. Type the app's first code.
  5. Save 10 backup codes (copy or download, shown once).
- **Remove an app**, or make new backup codes. Both ask for a code first.
  Removing the last app turns two-step off and deletes the backup codes. The
  verified recovery email is told when two-step is turned on or off.
- **Recovery email.** It must be verified with a code mailed to it before
  "Forgot password?" sends anything there. Verifying the current address needs
  nothing more. A new address needs "is it you?" first (the authenticator code
  when two-step is on, otherwise the password), then the mailed code. The old
  address is told about the change.

## How it works

`deploy/authentik/two_step.py` (run it with
`sudo docker exec -i edge-authentik-1 ak shell < deploy/authentik/two_step.py`;
safe to run again) sets up:

- `aird-recovery` ("Forgot password?"):
  - order 15: a deny stage when the account's email isn't equal to the user
    attribute `aird_recovery_verified`. Unknown names still get the usual
    "check your email" screen.
  - order 25: after the link is opened, the authenticator code (or a backup
    code, or a passkey) for anyone who has one.
- `aird-confirm`, `aird-two-step-setup`, `aird-backup-codes`: Aird runs these
  from the server (`aird/core/two_step.py`). Each one first identifies the
  person, then asks for a code if they have an authenticator or backup codes,
  otherwise for the password. None has a login stage, so none signs anyone in.
  A setup in progress keeps its Authentik flow cookie in `two_step_runs` for
  10 minutes, because the QR code and the first code arrive in separate
  requests, possibly on different workers.
- It also marks emails proved by an invitation (Authentik email device
  confirmed for that address) as verified.

Aird lists, renames and deletes devices with the admin API
(`/authenticators/admin/...`). Wrong passwords or codes count in
`two_step_failures`: 5 in 15 minutes per person, then 429.

## Known limits

- Authentik's code library throttles retries after a wrong code (1 s, 2 s,
  4 s...). A retry inside that window is refused as a wrong code.
- An account whose email isn't verified gets a clear refusal from "Forgot
  password?", which tells someone guessing names that the account exists.
- Mail apps that sign in with app passwords don't use two-step sign-in.
- Someone who loses their phone and has no backup codes needs an admin to
  remove the authenticator in Authentik.
