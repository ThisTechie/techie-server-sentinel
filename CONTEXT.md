# Techie Server Sentinel

A self-hosted service that watches the health of a single home server — its hardware, the services it runs, and its pending updates — and reports to its Operator through a Tailscale-only Dashboard and a Discord bot. It also follows media Requests from asking to watching.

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
An Alert Rule, or one subject of it such as a single Watched Service, temporarily prevented from firing new Alerts until a set time.
_Avoid_: Muted, disabled, paused

**Maintenance**:
A period the Operator sets for planned work, during which Alerts are recorded but their messages are held back and summed up at the end.
_Avoid_: Snoozed (which stops Alerts of one rule or subject from firing), downtime, silent mode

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

**Media Board**:
The single Discord message, in a Guild the Operator shares with Requesters, that Sentinel edits in place to tell them whether they can watch on Jellyfin and request on Seerr.
_Avoid_: Status Board (the Operator's own, covering every Watched Service), status embed

**Presence**:
Sentinel's own Discord indicator and status line, showing Up, Degraded or Down to everyone who shares a Guild with it.
_Avoid_: Status (a Watched Service's health), activity

### Storage

**Volume**:
A local filesystem on the Host whose free space Sentinel watches against Operator-set Warning/Critical thresholds (percent or absolute, whichever trips first).
_Avoid_: Disk, drive, partition

**Fill Forecast**:
The projected time until a Volume or Network Mount is full, extrapolated from its recent fill rate.
_Avoid_: ETA, prediction

**Network Mount**:
Remote storage mounted on the Host (e.g. the Synology share). It is a Watched Service, and its free space is watched against Operator-set thresholds like a Volume's. It is not a Volume, because it can be unreachable: its free space is then unknown, which is not a breach.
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

### Media requests

**Request**:
One person's ask, made in Seerr, for a movie or for one or more seasons of a show.
_Avoid_: Order, job, download

**Requester**:
The person who made a Request, known by their Jellyfin account. Sentinel can message them only once the Operator has linked that account to a Discord user.
_Avoid_: User, Guest (Techie Downloader's term), member

**Ready**:
The condition of a Request once everything asked for that has been released can be watched in Jellyfin: the movie, or every aired episode of every requested season. A Ready Request may still gain episodes as they air.
_Avoid_: Complete (ambiguous between downloaded, copied and watchable), available

**Request Tracker**:
The single direct message a Requester gets for a Request, edited in place as the Request progresses.
_Avoid_: Status Board (that shows Watched Services), confirmation, notification

**Ready Notice**:
The second, separate direct message sent once, when a Request first becomes Ready.
_Avoid_: Completion message, alert

**Size Summary**:
The Operator's at-a-glance estimate of a Request: its hours of video, its likely download size, and a rating of Light, Heavy or Too big against the Host's free space.
_Avoid_: Quota (Seerr's limit on how much a person may request), length

**Failed Request**:
An approved Request that Seerr could not hand to Radarr or Sonarr.
_Avoid_: Stalled (a different condition), errored

**Stalled Request**:
An approved Request with a released movie or aired episode that has not reached qBittorrent within the Operator's chosen number of hours.
_Avoid_: Failed (a different condition), stuck

**Blocked Request**:
An approved Request that reached qBittorrent but has stopped moving towards Ready: its download, its copy to the Synology, or its appearance in Jellyfin has made no progress for longer than the Operator allows.
_Avoid_: Stalled (which means nothing reached qBittorrent; qBittorrent's own "stalled" means a torrent with no active peers)

**Waiting for Release**:
The condition of an approved Request whose title is not out yet. It is not Failed, Stalled or Blocked.
_Avoid_: Pending (which means awaiting the Operator's decision)

### Backups

**Backup**:
One encrypted, restorable copy of the Host's own data on the Synology, made by a separate root service that Sentinel schedules but does not run.
_Avoid_: Snapshot, sync, archive

**Overdue Backup**:
The condition of having no successful Backup within the time its schedule allows. A pause stops the clock.
_Avoid_: Missed, late

**Smart Delay**:
Holding a due Backup while people are playing or watching, up to the Operator's longest wait, if there is one.
_Avoid_: Snooze (which is for Alert Rules), pause (which is for whole days)

### Home PC

**Home PC**:
The Operator's own computer on the Host's home network, which Sentinel can wake. It is not a Watched Service: being off is normal, so it never raises an Alert or affects any Status. Sentinel shows it to the Operator by its device name.
_Avoid_: PC, desktop, machine, Watched Service

**Awake**:
The condition of the Home PC when it can be reached over the network.
_Avoid_: Up (a Watched Service's Status), online, on

**Asleep or off**:
The condition of the Home PC when it cannot be reached. Sentinel cannot tell sleep from shutdown, so it never claims either one. When the check itself could not run, the condition is Unknown instead.
_Avoid_: Down (a Watched Service's Status), offline

**Wake**:
One confirmed attempt by the Operator to bring the Home PC to Awake. It succeeds when the Home PC goes from not Awake to Awake, and otherwise ends without a result after a set time. If the Home PC already looked Awake, the result cannot be known. Only one can be in progress, wherever it was started.
_Avoid_: Boot, start, power on, ping

### TV

**TV App**:
Moonfin, the Jellyfin app that is sideloaded on the Operator's Samsung TV, and the only thing Sentinel can install. Its new versions are not Pending Updates, which are the Host's own.
_Avoid_: Client, Moonfin update source, Watched Service

**Offer**:
A newer version of the TV App that is downloaded, checked and waiting for the Operator to install or skip it.
_Avoid_: Pending Update, Alert

### Phones

**Phone**:
An Android device on which the Operator has turned Alerts on in Sentinel's app. It gets every Alert, even when it is not on the tailnet.
_Avoid_: Device, client, subscriber

**Gate**:
The only part of Sentinel that the internet can reach: a separate, powerless program that passes on what a Paired Phone has signed. It is a Public Exposure, and needs approving like one.
_Avoid_: Proxy, gatekeeper, public API

**Paired Phone**:
An Android device that may use Sentinel through the Gate, known by its public keys. Being paired and getting Alerts are separate: a device can be either, or both.
_Avoid_: Trusted device, registered phone

### ThisTechie AI

**ThisTechie AI**:
The Operator's sibling Discord scam-screening bot on the Host; a Watched Service. Its own glossary lives in its project.
_Avoid_: Techie bot, mod bot

**Outage** (ThisTechie AI's term):
A period in which ThisTechie AI's classifier is failing. Sentinel reports an open Outage as Degraded, not Down.
