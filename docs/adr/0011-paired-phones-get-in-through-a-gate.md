# Paired phones get in from the internet through a Gate that Sentinel does not trust

The Operator wants to use the app without the VPN on their phone. ADR-0010 rejected publishing the Dashboard with Funnel, and that still stands: the Dashboard stays on the tailnet, and Sentinel refuses to serve if its port is funnelled. Instead a second, much smaller entrance is published: the Gate, at `/phone` on port 443.

Funnel says nothing about who is calling, so each request is signed. The app makes two P-256 key pairs in the phone's secure hardware, which the private keys cannot leave. One signs what the app does by itself. The other works only after the phone's screen lock, once per signature, and is needed to wake the Home PC, decide a Request, start or end Maintenance, or snooze a whole Alert Rule. The public keys are given to Sentinel over the tailnet, so a phone cannot be added from the internet, and doing it raises an Alert.

Sentinel's own user is in the `docker` group, which amounts to root (ADR-0003). It must therefore not be the program that strangers can talk to. The Gate is a process of its own, with its own user, no network, nothing to write to and no secrets. It checks the signature and passes the request on unchanged over a Unix socket.

Sentinel does not trust the Gate either. It checks the signature again, refuses a request it has seen or that is more than 90 seconds off, and encrypts the answer with a key that only it and the phone hold. Somebody who took the Gate over could turn requests away, but not make one up, change one, or read an answer.

## Considered

- **Sentinel answering Funnel itself.** Rejected: any flaw in how it reads requests would be a flaw in a program with root's reach.
- **A password or token.** Rejected: it can be guessed, copied from the phone, or read by whoever takes over the Gate.
- **TLS client certificates.** Rejected: Funnel ends TLS in Tailscale, before the Gate.
- **Actions without the screen lock.** Rejected for those with effects outside Sentinel. Acknowledging, and snoozing one subject, only quieten messages about something already known, so they go without. Snoozing a whole Alert Rule could hide a problem that has not happened yet, so it does not.

## Consequences

- Setting it up needs root once, for the Gate's user and units. Updating the Gate does too, as Sentinel must not be able to change what runs there.
- `:443/phone` is a Public Exposure like any other, and has to be approved.
- Anyone can find the address, and flood it. The Gate limits sizes, times, connections, memory and CPU. At worst the app falls back to the tailnet. The Dashboard and Alerts do not depend on the Gate.
- The actions a phone has are listed in `server/src/remote.ts`. Settings, Backups and pairing are not among them, and are not to be added. Nor is the list of pending updates: it is a list of ways in.
- Whoever holds the unlocked phone can see the server's state, its history and the Requests, and acknowledge and snooze. Removing the phone in the Dashboard ends that at once.
