# Alerts reach the Operator's phones through Firebase, encrypted

> Extended by ADR-0011: the app can also be used without the tailnet, through the Gate. The Dashboard still cannot.

The Operator's Android app shows Sentinel beside their Fitbit Air. It reads and acts through the Dashboard's API over the tailnet, like a browser (ADR-0004). Alerts are different: they have to arrive while Tailscale is off on the phone, and buzz the band.

Sentinel therefore sends each Alert event out through Firebase Cloud Messaging. Nothing new listens on the Host, and nothing is published to the internet.

Google carries the messages, so they are encrypted. The phone makes a random AES-256 key and gives it to Sentinel over the tailnet when the Operator turns Alerts on. Google sees that a message was sent, when, to which phone, and whether it is urgent, but not what it says.

## Considered

- **Publishing the Dashboard with Funnel.** Rejected: Funnel gives no Tailscale identity, so it would need a login of its own in front of controls that approve Requests, change settings and wake the Home PC. Sentinel refuses to serve on a funnelled port for this reason.
- **The app asking Sentinel every few minutes.** Rejected: it needs the VPN on all the time, costs battery, and an Alert could be minutes late or missed.
- **A Firebase SDK in Sentinel.** Rejected: signing in and sending take two HTTPS requests, which is not worth the dependency.

## Consequences

- The Firebase key file is a new secret on the Host. It can send messages to the app, but a message that is not encrypted with the phone's key is ignored.
- Phone keys are in Sentinel's database. Anyone who can read it can already read every Alert.
- Phones have their own queue, so a problem with Discord does not hold them up, or the other way round.
- The dead-man's switch does not cover phone messages. Discord stays the channel it watches.
