# Sentinel may update the TV App, when the Operator says so

Moonfin is sideloaded on the Operator's Samsung TV, so no store updates it, and a package has to be signed and pushed from the Host. The Operator wants to be told about new versions and install one with a button. This is the fourth opt-in after ADR-0006, ADR-0007 and ADR-0009. Sentinel checks for, downloads and verifies new versions by itself, but installs one only after the Operator confirms it. It can install this one app on this one TV, and nothing on the Host.

Samsung's tools run in a short-lived container from an image pinned by digest. It gets the package, the certificate's folder and the TV's address, and ends by itself.

## Considered

- **Installing automatically.** Rejected: Sentinel can see Jellyfin and Plex on the TV but not other apps, so it could interrupt a film, and a bad release would arrive unseen.
- **Making it an Update Source.** Rejected: those are checked on a shared schedule, show commands to run on the Host and are kept off the Gate, and none of that fits.
- **Installing Samsung's tools on the Host.** Rejected: they need an old Java and several GB, and the container leaves nothing behind.

## Consequences

- The TV must stay in Developer mode with the Host's address, and keep its own address.
- The TV accepts an update only if it is signed with the same certificate as the installed app. Sentinel keeps its copy in `data/tv-app/signing`. The certificate is the one in the public image, so it proves nothing about who made a package: the checksum from GitHub does that.
- Whoever controls Moonfin's GitHub releases controls what is offered. The Operator's confirmation is the only check on that.
- Anyone who took over the Dashboard, the Operator's Discord account or an unlocked Paired Phone (ADR-0011) and its screen lock could install the latest Moonfin on the TV, and nothing else.
