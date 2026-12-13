# Techie Server Sentinel

A self-hosted service that watches the health of a single home server — its hardware, the services it runs, and its pending updates — and reports to its Operator through a Tailscale-only Dashboard and a Discord bot.

## Language

**Host**:
The single physical machine Sentinel watches and runs on.
_Avoid_: Server (collides with Discord "server"), machine, box, node

**Guild**:
A Discord server. Always "Guild", never "server", to avoid collision with Host.
_Avoid_: Discord server, server

### Service health

**Watched Service**:
Anything on the Host whose health Sentinel checks — a systemd unit, a Docker container, Tailscale, Netdata, ThisTechie AI, etc.
_Avoid_: Monitor, target, app

**Service Group**:
A named set of Watched Services whose Statuses roll up into one group Status for display (e.g. "Media Stack"). Alerts are never raised against a group, only its members.
_Avoid_: Stack, cluster, category

**Service Check**:
One attempt to determine a Watched Service's health, producing a Check Result.
_Avoid_: Ping, probe, test

**Check Result**:
The outcome of one Service Check: a Status, a timestamp, and an explanatory detail.

**Status**:
One of `Up`, `Degraded`, `Down`, or `Unknown`. `Unknown` means the Service Check itself could not run, which says nothing about the service.
_Avoid_: State, health (as a noun for this value)

**Critical Service**:
A Watched Service whose failure takes others down with it (e.g. gluetun, which carries qbittorrent's traffic).

### Alerting

**Operator**:
The single person who owns the Host and receives Sentinel's reports.
_Avoid_: User, admin, owner

**Alert Rule**:
An Operator-configured condition over metrics, Check Results, or update state, with a Severity and a hold duration that must elapse before it fires.
_Avoid_: Trigger, threshold, condition, notification rule

**Alert**:
One occurrence of an Alert Rule being breached. It is Firing until the condition clears, then Resolved.
_Avoid_: Incident, notification, event

**Acknowledged**:
An Alert the Operator has seen; it stays Firing but no longer sends reminders.
_Avoid_: Muted, dismissed

**Snoozed**:
An Alert Rule temporarily prevented from firing new Alerts until a set time.
_Avoid_: Muted, disabled, paused

**Severity**:
One of `Info`, `Warning`, `Critical`, assigned per Alert Rule.
_Avoid_: Priority, level

**Mention Policy**:
The Operator's per-Severity (overridable per Alert Rule) choice of whether a Discord message @mentions them.
_Avoid_: Ping setting, notify level

### Reporting

**Report**:
A scheduled or on-demand Discord summary of Host health, Watched Service uptime, Alerts, and pending updates over a period.
_Avoid_: Digest, summary, notification

**Status Board**:
The single Discord message Sentinel continuously edits in place to show current Status of every Watched Service and Service Group.
_Avoid_: Status message, live post

### Storage

**Volume**:
A local filesystem on the Host whose free space Sentinel watches against Operator-set Warning/Critical thresholds (percent or absolute, whichever trips first).
_Avoid_: Disk, drive, partition

**Fill Forecast**:
The projected time until a Volume is full, extrapolated from its recent fill rate.
_Avoid_: ETA, prediction

**Network Mount**:
Remote storage mounted on the Host (e.g. the Synology share). It is a Watched Service checked for connectivity only; it is not a Volume and its free space is not watched.
_Avoid_: Network Volume, NAS, share

### Updates

**Update Source**:
A place Sentinel asks for available updates: apt, firmware (fwupd), snap, container images, Tailscale, or Netdata.
_Avoid_: Repo, channel, feed

**Pending Update**:
An available, not-yet-applied update reported by an Update Source.
_Avoid_: Outdated package, upgrade

**Security Update**:
A Pending Update the Update Source marks as fixing a security issue.

**Reboot Required**:
The Host state in which an applied update only takes effect after a restart.
_Avoid_: Pending reboot, restart needed

### Exposure

**Public Exposure**:
A Host port or path published to the public internet via Tailscale Funnel.
_Avoid_: Open port, public service

**Approved Exposure**:
A Public Exposure the Operator has explicitly allowed (initially Jellyfin and Seerr). Any Public Exposure not approved raises an Alert.
_Avoid_: Whitelist, allowlist entry

### ThisTechie AI

**ThisTechie AI**:
The Operator's sibling Discord scam-screening bot on the Host; a Watched Service. Its own glossary lives in its project.
_Avoid_: Techie bot, mod bot

**Outage** (ThisTechie AI's term):
A period in which ThisTechie AI's classifier is failing. Sentinel reports an open Outage as Degraded, not Down.
