# Sentinel may wake the Home PC, and learns whether it is Awake from Tailscale

The Operator wants to wake their own PC from the Dashboard and Discord, and see whether it is on. This is the third opt-in after ADR-0006 and ADR-0007. Sentinel broadcasts a Wake on LAN packet on the home network, which needs no privilege (ADR-0003). It cannot put the PC to sleep, shut it down or run anything on it.

The PC is not a Watched Service. Being off is normal for it, so a Status would turn the Dashboard red, raise Alerts and spoil uptime figures for nothing.

## Considered

How to tell whether it is Awake:

- **Tailscale's Online field (chosen).** Sentinel already reads `tailscale status` every minute, so it adds no work. It notices sleep after about a minute and a half, which is good enough because waking is never blocked.
- **Ping.** Faster, but Windows ignores it until a firewall rule is added on the PC.
- **The Host's ARP table.** Rejected: some network cards answer ARP while the PC sleeps.

## Consequences

- If Tailscale is stopped on the PC, it looks Asleep or off while it is on.
- Anyone who took over the Dashboard or the Operator's Discord account could turn the PC on, and nothing more.
- Everyone who can read the Status Board's channel can see whether the PC is on.
