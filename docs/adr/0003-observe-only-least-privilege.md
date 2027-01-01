# Sentinel observes only, as the Operator's unprivileged user, with no sudo

Sentinel runs as a systemd **user** unit of the Operator's account (linger on), the same way ThisTechie AI runs. It never uses sudo. It is observe-only: it never restarts services or applies updates. Its Dashboard and Discord bot are network-facing, so running as root would turn any bug there into full Host compromise. Remediation actions may be added later as explicit opt-ins. The first opt-in, deciding Seerr Requests, is ADR-0006; the second, scheduling Backups, is ADR-0007; the third, waking the Home PC, is ADR-0009; the fourth, updating the TV App, is ADR-0012.

Everything Sentinel needs is readable without root:
- SMART and NVMe health come from Netdata's nvme collector, not `smartctl`.
- apt uses `apt-get -s dist-upgrade`; firmware uses `fwupdmgr get-updates --json` (via fwupd's D-Bus service).
- ThisTechie AI is checked with `systemctl --user`; system units with plain `systemctl is-active`.
- The RAM clock is configuration (`SENTINEL_RAM_CLOCK`, default 3200 MT/s), because `dmidecode` needs root.

## Considered

A dedicated `sentinel` user with a sudoers allow-list (`smartctl`, `dmidecode`). Rejected once Netdata turned out to supply SMART data: no root-only reads remain, so the extra user and sudoers file would add setup and attack surface for nothing. ThisTechie AI being a user unit also means a separate user could not see it.

Note: the Operator's account is in the `docker` group, which is effectively root-equivalent; accepted because container status is core to Sentinel's purpose.
