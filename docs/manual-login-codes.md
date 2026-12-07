# Handing out login codes by hand

Login is an emailed code. When there is no mail service — the provider is
frozen, unpaid or gone — the operator can mint a code and pass it on through
any channel, and the person types it into the login screen as if it had been
mailed.

## Minting a code

On the server, inside the running app's container:

```bash
docker exec pomodorus-app-1 pomodorus code someone@example.com
```

It prints the six digits and when they expire. The code is an ordinary one in
every respect but its life: bound to that address, single use, destroyed after
five wrong guesses, and superseding any earlier code for the address. It lasts
an hour (`auth.ManualCodeTTL`) rather than ten minutes, because the hand-off
goes through a person.

This works whether or not mail is on. With mail on it is a way in for somebody
whose mail is not arriving.

## Why it goes through the running server

Codes are hashed with a secret generated at boot and held only in the server's
memory, so nothing outside that process can mint one it will accept — not a
row written by hand, not a second process. `pomodorus code` therefore asks the
running server, over a listener on `ADMIN_ADDR` (default `127.0.0.1:8091`).

That listener has no authentication; being able to reach it is the
authentication. Config refuses any address that is not loopback, so inside a
container it is reachable through `docker exec` and from nowhere else. It is
not on the public mux, and the compose file publishes nothing for it.

## Turning mail off

Set `LOGIN_CODES=manual` in the app's environment and restart. Asking for a
code then answers exactly as before, so the login screen moves on to the code
field, but sends nothing and mints nothing: a code nobody can read would only
supersede the one the operator handed over when the person taps "send" again
while waiting. The SMTP settings are ignored and may stay as they are.

`LOGIN_CODES=email` (the default) turns it back on.
