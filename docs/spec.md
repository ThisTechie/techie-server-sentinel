# Techie Server Sentinel — Specification

Status: built (December 2026). §16 (media requests) is live; direct messages to Requesters have been used for real; approving from the buttons has not.
Vocabulary follows [CONTEXT.md](../CONTEXT.md); decisions are recorded in [docs/adr](adr/). Where this spec and an ADR disagree, the ADR wins and this spec should be fixed.

## 1. Purpose

Sentinel watches one Host (a Dell OptiPlex 3000 mini PC running Ubuntu) and tells its Operator about:

- hardware and resource health, live and historical;
- the Status of every Watched Service;
- Volume and Network Mount free space, and the Network Mount's connectivity;
- Pending Updates, Security Updates and Reboot Required;
- any Public Exposure the Operator has not approved;
- Requests made in Seerr, from asking to watching (§16).

It reports through a tailnet-only web **Dashboard** and its own **Discord bot** in the Operator's dedicated Guild.

### Non-goals

- **No remediation.** Sentinel never restarts services, applies updates or changes configuration on the Host (ADR-0003). Its only write actions are approving or denying Requests in Seerr (ADR-0006), scheduling Backups (ADR-0007), waking the Home PC (ADR-0009) and updating the TV App (ADR-0012).
- **No collection of its own metrics.** Netdata is the metrics source (ADR-0001).
- **No multi-host or multi-user support.** There is one Host and one Operator.
- **No duplicate ThisTechie AI alerts.** That bot reports its own Outages, so Sentinel shows them on the Dashboard only.

## 2. Architecture

```
                 tailnet (Operator only)          Discord (Operator's Guild)
                         │                                   ▲
            tailscale serve :8445 (HTTPS)                    │
                         │                                   │
┌────────────────────────▼───────────────────────────────────┴──────┐
│ Sentinel — one Node/TypeScript process, user `sentinel`            │
│                                                                     │
│  Web server (Unix socket) ── REST + live stream ── React UI         │
│  Scheduler ── Service Checks ── Update checks ── Funnel watcher     │
│  Alert engine ── Discord bot (discord.js) ── Report builder         │
│  SQLite store                                                       │
└──────┬───────────┬────────────┬───────────┬────────────┬───────────┘
       │           │            │           │            │
   Netdata API  Docker socket  systemctl   read-only tools    child processes
   :19999       (docker group)  (+ --user)  (apt -s, fwupdmgr,  (NFS checks with
                                            tailscale, snap)    timeouts)
```

- **Stack** (ADR-0002): Node + TypeScript, discord.js, React + Vite, uPlot for charts, and SQLite.
- **One process.** A systemd user unit (`techie-server-sentinel.service`) runs it with `Restart=always`. It also pings a healthchecks.io dead-man's switch every minute, so the Operator still hears about it if Sentinel itself dies. It reports failure there instead when, for 5 minutes, Discord has been disconnected or has not accepted a waiting Alert message, or when Service Checks or alert evaluation have stopped finishing. At healthchecks.io that is the check's `/fail` address, with the reason but no names or addresses; for any other service it stops pinging.
- **Least privilege** (ADR-0003):
  - Runs as the Operator's own user (in the `docker` group) as a systemd user unit, like ThisTechie AI. It needs no sudo at all.
  - Every read it makes works without root: apt simulation, `fwupdmgr get-updates`, `tailscale serve status`, and Netdata for SMART.
- **Hang isolation.** The Synology NFS mount is `hard`, so touching it can hang a process forever. Every check that touches the mount runs in a child process with a timeout and is killed if it overruns. The main process never touches the mount.

## 3. Metrics (from Netdata)

| Area | Metrics |
|---|---|
| CPU | Total %, per-thread % (8 threads), clock per core, pressure (PSI some/full), load average |
| Memory | Used by programs, file cache (reclaimable), available, swap used, memory pressure. RAM clock is configuration (`SENTINEL_RAM_CLOCK`, 3200 MT/s), since reading it needs root. |
| Temperatures | CPU package, NVMe composite, Memory, Ambient (in chassis). Dell "Video" sensors (always 0) and "Other" sensors (unidentified) are hidden; see [future/sensor-labelling.md](future/sensor-labelling.md). |
| Cooling | CPU fan rpm and duty % |
| Disk | Throughput, IOPS, utilisation, and latency per device. SMART data comes from Netdata's nvme collector, refreshed hourly: health, wear %, media errors, power-on hours and unsafe shutdowns. |
| Network | Throughput and errors per interface: LAN, `tailscale0`, and the gluetun tunnel |
| Media playback | CPU used by Jellyfin, Plex and Tailscale as a share of the whole CPU, and how many people are watching Jellyfin (recorded, but not charted). From the kernel's count for each systemd unit, which covers every process it starts, such as ffmpeg. Playback is not told apart from other work such as library scans. Reading from the Synology is done by the kernel for no app in particular, and graphics chip work is not measured. |
| Apps and containers | CPU as a share of the whole, memory without file cache, and restarts per container; CPU and memory for Jellyfin and Plex |
| Host | Uptime, last boot time, kernel version |

- **Live view:** the Dashboard streams 1-second samples, relayed by the server from Netdata over SSE or WebSocket.
- **History:** Sentinel averages the live samples into one-minute buckets and keeps them in SQLite for 8 days, then as hourly averages and peaks for good, because Netdata keeps no per-thread CPU, per-app CPU or gluetun tunnel history.
  - A peak is the highest one-minute average within the hour, or the lowest for available memory and fan speed.
  - Hours are summed up as they end, and at start for any that are missing.
- **For the app:** the state also holds the last 15 minutes of CPU, memory, network and temperatures as 10-second averages, with the current load, clock and fan speed. The newest point is the latest sample. `GET /api/recent` gives this alone, and the app asks for it every 2 seconds while its Overview is open. For its Metrics page, `GET /api/metrics?range=` gives everything the Dashboard's page shows for a range in one answer, and `GET /api/metrics/live` the last 15 minutes of every metric, again every 2 seconds.
- **If Netdata is unreachable:** the Dashboard shows "No live metrics" and the *Netdata unreachable* Alert Rule fires.

## 4. Watched Services and Service Checks

A Service Check produces a Check Result with a Status (Up, Degraded, Down or Unknown) and a one-line detail. A Watched Service raises Down after **3 consecutive failed checks**, or after a time set for that service in Settings ("Alert after", 10 minutes for Techie Downloader library and unset for the rest). Time spent Unknown doesn't count towards it. A check that cannot run returns Unknown and never counts as Down, but has its own Alert Rule (§8). The count of failed checks survives a restart of Sentinel, so an open Alert stays open.

A Service Group shows the worst Status of its members, ranked Down, then Degraded, then Unknown, then Up. Alerts are always raised against individual services, never against a group.

| Group | Watched Service | Check |
|---|---|---|
| Network | Tailscale | `tailscale status`: backend Running, Host online |
| Network | Funnel | Funnel configuration compared with the list of Approved Exposures (§7) |
| Network | Jellyfin (public), Seerr (public) and Techie Downloader (public) | A request from the internet. The Host's name is looked up in public DNS (`SENTINEL_PUBLIC_DNS`, default 1.1.1.1) and the request goes to that address, so it comes back in through Funnel like a visitor's. Degraded if the certificate expires within 7 days. Watched only while the exposure is approved (§7), and Unknown while the service itself is Down or Tailscale is not Up. |
| Media stack | gluetun (**Critical Service**) | Container running and healthy. Its VPN exit IP, read from gluetun's control API, must differ from the home IP. The home IP is detected each check by asking a public IP-echo service from outside the VPN; if that lookup fails, the leak check is Unknown. |
| Media stack | qbittorrent | Container running and healthy. Traffic goes through gluetun. |
| Media stack | prowlarr, flaresolverr, sonarr, radarr, bazarr, seerr, deunhealth | Container running and healthy (if a healthcheck is defined). Degraded if it restarted 3 or more times in 1 h. |
| Media servers | Plex | systemd unit active, and an HTTP request to :32400 succeeds |
| Media servers | Jellyfin | systemd unit active, and an HTTP request to :8096 succeeds |
| Media servers | Techie Downloader | Container running and healthy, and `GET 127.0.0.1:8447/healthz` succeeds. Degraded if it reports a problem: the Premium sign-in needs renewing, a yt-dlp update failed, or storage is full. |
| Media servers | Techie Downloader library | Container running and healthy. Not checked while the Synology is Down, because it cannot work without it. |
| Game | AMP | Container up, and its panel answers HTTP. `ampinstmgr`, which starts and stops AMP with the Host, is judged with it: Down says so if that unit failed, and AMP running without it is Degraded. |
| Game | playit | systemd unit active |
| Host services | AMP isolation | `amp-isolation.service` active: the Operator's own firewall that keeps AMP away from programs on the Host. Watched only if that unit is installed. The rules themselves can only be read by root, so removing them by hand goes unnoticed. |
| Host services | Samba | `smbd` and `nmbd` active |
| Host services | Docker (**Critical Service**) | Unit active, and the API answers |
| Host services | Netdata | Unit active, and the API answers |
| Host services | smartd | Unit active |
| ThisTechie AI | ThisTechie AI | `thistechie-ai.service` active, and `GET 127.0.0.1:8787/healthz` succeeds (ADR-0005). An open Outage means Degraded. |
| Storage | Synology video (Network Mount) | Four steps in order, each with a timeout, stopping at the first failure: ping the NAS, then the NFS port, then the mount is present, then `statfs` |

**Status page history:**
- Raw Check Results feed a 24-hour status strip for each service on the Services page.
- Hourly rollups feed the 30-day uptime % for each service.

## 5. Storage

- **Volumes:** `/` and `/boot/efi`.
  - Each Volume has Warning and Critical thresholds. Each threshold can be a percentage or an absolute GB amount; whichever trips first counts. Defaults are Warning below 15% free and Critical below 5% free.
- **Fill Forecast:** a linear extrapolation of the last 7 days of Volume samples. The rule warns if the Volume will be full within 3 days, or the Network Mount within 14.
- **Network Mount** (the Synology): its free space has the same thresholds, Fill Forecast, bar and Report line as a Volume. Defaults are Warning below 10% or 500 GB free, and Critical below 3% or 150 GB.
  - It is read by the Service Check's `statfs`, which runs in a child process with a timeout. Nothing else touches the mount, and mount options are left as they are.
  - While it cannot be reached, its free space is unknown. An open Alert about its space stays open, no new one is raised, and the bar shows the last known figure and its age.
  - Low space only raises an Alert. It doesn't change the Synology's Status, the Media Board or the bot's presence.

## 6. Updates

| Update Source | How | Default interval |
|---|---|---|
| apt | Simulated upgrade, flagging Security Updates. Also reads `/var/run/reboot-required`. | 6 h |
| Firmware | `fwupdmgr get-updates` | 24 h |
| snap | `snap refresh --list` | 24 h |
| Container images | Look for a newer version tag written like the current one (5.3.0 finds 5.3.1) and built later, and compare the digest of the current tag to notice a rebuilt image | 24 h |
| Tailscale, Netdata | Compare the installed version with the latest release | 24 h |

These are observe-only. Sentinel never applies an update to the Host. The TV App is separate (§22).

**How to update.** Each Pending Update has an info button that shows the commands to apply it by hand, with a Copy button and notes on side effects. Each Update Source with more than one update also gets an "Update all" command. Commands are built in `server/src/howto.ts`:

| Update Source | Command |
|---|---|
| apt | `sudo apt update`, then `sudo apt install --only-upgrade <package>`; for all at once, `sudo apt full-upgrade` |
| Firmware | `sudo fwupdmgr refresh`, then `sudo fwupdmgr update <device id>`; applied at the next reboot |
| snap | `sudo snap refresh <names>` (optional, since snapd refreshes on its own) |
| Container images | `cd <compose dir> && docker compose pull <service> && docker compose up -d <service> <dependents>`, from the container's Compose labels. Containers sharing its network (qbittorrent on gluetun) are recreated with it. Containers not started by Compose (AMP) get no command. For a newer version, a note says to change the tag in the Compose file first. |
| Tailscale | apt if installed from the Tailscale apt repo, otherwise `sudo tailscale update`. Warns that the Dashboard drops briefly. |
| Netdata | apt for `binpkg-deb` installs, the Netdata updater for static installs, per `.install-type` |
| Reboot Required | `sudo reboot` |

Names, device ids and paths must match a strict pattern before they are placed in a command; anything else gets a note and no command.

## 7. Public Exposure

- Every 5 minutes, Sentinel reads `tailscale funnel status`. Any Public Exposure that isn't on the Approved Exposure list raises a Critical Alert. The list starts with Jellyfin (`:443/jellyfin`), Techie Downloader (`:443/downloader`) and Seerr (`:8443`).
- **Self-protection** (ADR-0004): if the Dashboard's port (:8445) is ever funnelled, Sentinel stops serving the Dashboard and raises a Critical Alert. Port :8445 can never be approved.

## 8. Alerting

**Lifecycle.**
- An Alert Rule must hold for its whole hold time before it fires. The Alert is then **Firing**, and becomes **Resolved** once the condition clears.
- The Operator can **Acknowledge** an Alert. It stays Firing, but reminders stop.
- The Operator can **Snooze** what one Alert is about, such as one service, or a whole Alert Rule, until a chosen time. While Snoozed, it fires no new Alerts and sends no reminders. The buttons in Discord snooze only what the Alert is about, `/snooze` a whole rule, and the Dashboard offers both.

**Maintenance.** For planned work, the Operator starts Maintenance on the Alerts page or with `/maintenance`, for 5 minutes to 24 hours.
- Alerts are still raised, resolved and recorded, but their Discord messages are held and no reminders are sent.
- *gluetun IP leak*, *Unapproved Public Exposure*, *Phone paired* and *Drive health* are never held.
- When it ends, one message lists what came and went and what is still Firing. Alerts still Firing are then sent as usual.
- The Status Board and the Media Board say that work is under way, and until when.
- It survives a restart of Sentinel. The dead-man's switch is not affected, so it still reports if the Host is off for longer than its grace time.

**Reminders.** A Critical Alert that hasn't been acknowledged is re-posted every 30 minutes. The interval is configurable: 15, 30 or 60 minutes, or off.

**Mention Policy.**
- Each Severity has a default: Critical mentions the Operator; Warning and Info don't.
- Each rule can override this with "follow policy", "always" or "never".

**Resolved messages:** sent by default. This can be turned off.

### Default Alert Rules

| Rule | Condition | Severity | Hold |
|---|---|---|---|
| CPU package temperature | above 85 °C | Warning | 2 min |
| CPU package temperature, severe | above 95 °C | Critical | 30 s |
| NVMe temperature | above 70 °C | Warning | 5 min |
| Ambient temperature (in chassis) | above 70 °C | Warning | 10 min |
| Fan stopped while hot | 0 rpm while CPU above 60 °C | Critical | 1 min |
| CPU usage | above 90% | Warning | 15 min |
| Memory available | below 10% | Warning | 5 min |
| Swap used | above 50% | Warning | 10 min |
| Watched Service Down | 3 failed checks in a row, or the service's own "Alert after" time | Warning (Critical for Critical Services) | — |
| Watched Service Degraded | Degraded (except ThisTechie AI) | Info | 10 min |
| Watched Service Unknown | cannot be checked (except ThisTechie AI, a Network Mount that is not set up, containers while Docker is Down, Techie Downloader library while the Synology is Down, and public addresses while the service behind them or Tailscale has a problem) | Warning | 10 min |
| gluetun IP leak | VPN exit IP matches home IP | Critical | immediate |
| Free space | below the thresholds of a Volume or the Network Mount (§5) | Warning or Critical, per threshold | 5 min |
| Fill Forecast | full within 3 days, or 14 for the Network Mount | Warning | — |
| Drive health | SMART warning, or a media error in the last 30 days. New errors undo an acknowledgement | Critical | immediate |
| Backup overdue or damaged | no good Backup within the time its schedule allows (§17); damaged is Critical | Warning | — |
| Security updates pending | a package has waited for more than 24 h, confirmed by a check in the last 30 min | Warning | — |
| Reboot Required | for more than 3 days since the first package that needed it | Warning | — |
| Firmware update available | any | Info | — |
| Unapproved Public Exposure | Funnel publishes something not approved | Critical | immediate |
| Phone paired | a phone was paired in the last 10 min (§20) | Warning | immediate |
| Netdata unreachable | no metrics | Critical | 2 min |

**ThisTechie AI exception.** By default, ThisTechie AI raises Alerts only when it is Down. Its Degraded state (an Outage) shows on the Dashboard only, because the bot already reports Outages itself.

## 9. Discord bot

- **Guild:** the Operator's dedicated Guild.
- **Who can use it:** commands and button presses are accepted only from the configured Operator Discord user ID. Everyone else is ignored. Requesters only receive direct messages (§16).

| Channel | Content |
|---|---|
| #alerts | One message per Alert: Severity, rule, detail, and a link to the Dashboard. Each has **Acknowledge** and **Snooze** buttons (1 h, 4 h, 24 h). Resolved Alerts are posted as replies. Messages wait in the database until Discord accepts them, for up to 7 days, and say so when they are late. An Alert that ended before it could be sent arrives as one message, without a mention. Offers of a new TV App version are posted here too (§22) |
| #reports | A daily Report at 09:00 and a weekly Report on Mondays. If Discord cannot be reached, it is tried again every minute for 6 hours |
| #status | The **Status Board**: a single message, edited in place every minute, showing every Service Group and Watched Service, and the Home PC with a **Wake** button (§18) |

**Media Board.** Optional, and off until a channel is picked in Settings, Media requests. It is one message in any Guild Sentinel is in, normally the one shared with Requesters. It uses the Service Checks in §4 and the Funnel state in §7, and never shows Check Result details, which can hold addresses.

| Section | Depends on | Down when | Degraded when |
|---|---|---|---|
| Watching on Jellyfin | Jellyfin, the Synology, Tailscale and Funnel | any of them is Down, Funnel no longer publishes Jellyfin, or its public address has failed 3 checks in a row | any is Degraded |
| Requesting on Seerr | Seerr, Tailscale and Funnel; then Radarr, Sonarr, Prowlarr, FlareSolverr, gluetun, qBittorrent and the Synology | Seerr or Tailscale is Down, Funnel no longer publishes Seerr, or its public address has failed 3 checks in a row | anything behind Seerr is Down or Degraded, because requests still go in but new titles are delayed |

- Overall it is Down when watching is Down, and Degraded for any other problem.
- It is edited every minute, and about 2 s after a Status changes. The time of the last check shows readers when the Host itself is offline.
- A failed edit is retried and never posts a second message. Picking another channel, or Off, deletes the old one.

**Connection.** A failed login, or a session Discord ends for good, is retried after 10 s, then at doubling intervals up to 5 minutes.

**Presence.** The bot shows Online when Up, Idle when Degraded or Unknown, and Do Not Disturb when Down, with a short status line. It follows the Media Board's overall Status by default, or the worst Status of every Watched Service, or stays Online. If the Host is offline, Discord shows the bot as offline.

**Report contents.** Each section can be toggled in Settings: Service uptime, Alerts raised, resource peaks, Storage and Fill Forecasts, and Pending Updates.

**Slash commands** (confirmed):

| Command | Does |
|---|---|
| `/status` | Current Status of every Service Group, plus headline metrics |
| `/report [daily\|weekly]` | Posts a Report now |
| `/alerts` | Lists Firing Alerts |
| `/ack <alert>` | Acknowledges an Alert |
| `/snooze <rule> <duration>` | Snoozes a whole Alert Rule, found by typing part of its name |
| `/maintenance <duration>` | Starts, changes or ends Maintenance (§8) |
| `/wake` | Wakes the Home PC, after asking (§18). Only when one is set up |
| `/updates` | Lists Pending Updates, highlighting Security Updates |

## 10. Dashboard

**Access** (ADR-0004, ADR-0008):
- Served only through `tailscale serve` at `https://<SENTINEL_TAILNET_NAME>:8445`. The HTTP server listens on a Unix socket that only the Operator's user and root can open, not on a port (ADR-0008).
- Requests are authorised by the `Tailscale-User-Login` header, and only the configured `SENTINEL_OPERATOR_LOGIN` is allowed in. There is no password.

**Pages.** These match the approved mockup in `web/`:

1. **Overview**
   - **In use:** whether anyone is watching Jellyfin or Plex or playing on an AMP game server, how many and who. It is checked every 30 s, from Jellyfin's and Plex's session lists and AMP's own player count, which covers every game AMP can count. Names come from the server list, for Minecraft only. Without an AMP account, only Minecraft servers are checked, and the text says Minecraft. Without a Plex token, Plex is not mentioned. A stream paused for over 30 minutes doesn't count; Plex doesn't say since when, so Sentinel counts from when it first saw the pause. What people watch is not shown. If any cannot be read, it says so instead of "Not in use". While a Backup runs, the same bar shows its step and progress.
   - The service **schematic**: the Host with its Service Groups and services, shown with Status lamps. gluetun and qbittorrent are drawn connected, to show that qbittorrent's traffic runs through gluetun.
   - Temperatures with sparklines, fan, Storage bars with the Fill Forecast, and live CPU, Memory and Network charts.
   - Firing Alerts, an Updates summary, and Host info.
2. **Metrics:** charts for every metric in §3, with a range picker and threshold lines drawn from the Alert Rules.
   - Up to 7 days (15 m live, 1 h, 6 h, 24 h, 7 d), from one-minute averages.
   - 30 days (2 h per point), 90 days (6 h), 1 year (1 day), and all time (whole days per point) once there is over a year. These come from the hourly history, with a fainter line for each peak. Gaps stay gaps.
   - Free space of `/` and the Synology, with their Warning and Critical limits. Ranges under a day show the last 24 h, because it is sampled every 10 minutes.
3. **Services:** every service with its Status, last-check detail, 30-day uptime and a 24-hour status strip.
4. **Alerts:** Firing Alerts and those Resolved in the last 7 days, with Acknowledge, Snooze and Maintenance. "Show older" adds earlier ones, 50 at a time.
5. **Updates:** Pending Updates grouped by Update Source, with Security Updates and Reboot Required highlighted. An info button on each shows how to apply it (§6). Also the TV App, which can be installed from here (§22).
6. **Settings:**
   - Alert rules, Notifications (Mention Policy, reminders, Discord channels and Operator ID), and Reports.
   - Phones that are sent Alerts (§19), with a test and Remove.
   - Watched services and groups, Storage thresholds, and Approved Exposures.
   - Sensor names and visibility, and check intervals.
   - A read-only Access and secrets section.

**Visual design.** A "control-room mimic panel":
- Pure #000 background (OLED-friendly) with muted enamel rules.
- Status lamps can be told apart by shape as well as colour:
  - Up: solid.
  - Degraded: half-filled.
  - Down: thick ring, blinking unless reduced motion is on.
  - Unknown: hatched.
- **Fonts:**
  - Headings use Nimbus Sans.
  - Body text uses Oxygen.
  - All digits use Nimbus Sans, through a 0–9 `unicode-range` face, so live numbers don't jiggle.
  - Both fonts are bundled with the app, so every device renders the same.
- Copy is in sentence case, and the layout works on mobile.

**Secrets** (bot token, dead-man's switch URL) live only in `.env`. The Dashboard never shows them and can't edit them.

## 11. Data retention (SQLite)

| Data | Kept |
|---|---|
| Raw Check Results | 30 days |
| One-minute metrics | 8 days |
| Hourly metrics, averages and peaks | for good (about 12 MB a year) |
| Hourly uptime rollups | for good |
| Alerts | for good |
| Update snapshots | 90 days |
| Alert messages waiting for Discord | 7 days |
| Alert messages waiting for a phone | 1 day |
| Volume and Network Mount samples | every 10 minutes for 8 days, then one an hour for good |
| Settings | indefinitely |

## 12. Default check intervals

| Check | Interval |
|---|---|
| Service Checks | 60 s |
| Synology connection | 60 s, with a 5 s timeout per step |
| Public addresses | 2 min |
| Funnel exposure | 5 min |
| SMART | 1 h |
| apt | 6 h |
| Other Update Sources | 24 h |
| TV App | 1 day, set on the Updates page (§22) |
| Status Board and Media Board edit | 60 s |

All intervals are configurable in Settings. Saving Settings is refused if they were changed elsewhere since the page was opened.

## 13. Dependencies on other work

- **ThisTechie AI `/healthz`** (ADR-0005): a loopback-only JSON endpoint on that bot's existing dashboard server (`127.0.0.1:8787`), returning at least whether the bot is running and any open Outage. This is a change in `~/projects/thistechie-ai`.
- **Techie Downloader `/healthz`**: a loopback-only JSON endpoint (`127.0.0.1:8447`) returning `status`, `problems` and `yt_dlp`. It lives in `~/projects/techie-downloader`.
- **Host setup** (sudo only for `tailscale serve`, ADR-0008): the systemd user unit in `deploy/`, and `tailscale serve --https=8445` pointing at Sentinel's Unix socket. See the README.

## 14. Open questions

None.

Resolved:
- **Home IP for the gluetun leak check:** detected automatically on each check (see §4).
- **RAM clock:** 3200 MT/s, confirmed by the Operator.
- **Slash commands:** confirmed as listed in §9.
- **LAN interface:** set by `SENTINEL_LAN_IF` (the default-route interface).
- **Image update checks:** once a day is acceptable despite registry rate limits.

## 15. Later

- Identifying the Dell "Other" sensors: [future/sensor-labelling.md](future/sensor-labelling.md).
- Opt-in remediation actions (ADR-0003).

## 16. Media requests

Sentinel follows each Request from Seerr to Jellyfin. The Operator decides Requests and hears about problems; each Requester follows their own Request by direct message.

### Sources

| Source | Read for | Written |
|---|---|---|
| Seerr | Requests, Requesters, Failed Requests, posters | Quality, approve, deny (ADR-0006) |
| Radarr, Sonarr | Quality profiles, release and air dates, runtimes, sizes of existing files, download queue, copies to the Synology | Never |
| qBittorrent | Every torrent: progress, speed, time left, state | Never |
| Jellyfin | Whether the movie or episodes can be watched | Never |

Sentinel polls these on the Host. A source that cannot be reached leaves Requests at their last known stage and never makes one Failed, Stalled or Blocked; the source's own Watched Service Alert covers it.

### Stages

| Tracker shows | Meaning |
|---|---|
| Pending | Awaiting the Operator's decision |
| Approved | Handed to Radarr or Sonarr; still looking for a copy |
| Waiting for release | Approved, but nothing requested is out yet |
| Queued | In qBittorrent, not downloading yet |
| Downloading | Downloading in qBittorrent, with progress |
| Transferring | Downloaded; being copied to the Synology, or copied and not yet in Jellyfin |
| Ready | Everything requested that has been released can be watched in Jellyfin |
| Denied | Denied by the Operator, with the reason if one was given |
| Removed | Deleted from Seerr before it was Ready |

**Shows.** A Request has one Tracker and one Ready Notice however many seasons it covers. Episodes can be at different stages, so the Tracker shows the busiest stage plus a count, such as "Downloading: 4 of 10 episodes in Jellyfin". Once Ready, a season still airing keeps updating the Tracker silently until its last episode is in Jellyfin.

**Matching with Jellyfin.** A movie matches by TMDB id or file name, an episode by its number or file name. File names matter because Jellyfin files some episodes under the wrong season when a release name leaves the season out.

### Problems

Each is an Alert Rule (§8) of Severity Warning, posted to #alerts with links to the title in Seerr, Radarr or Sonarr. Every wait is configurable.

| Rule | Condition | Default wait |
|---|---|---|
| Request Failed | Seerr could not hand it to Radarr or Sonarr | none |
| Request Stalled | The movie, or any aired episode requested, is released but has not reached qBittorrent, or the title is not in Radarr or Sonarr at all | 6 h after approval or release, whichever is later |
| Request Blocked: no progress | A download has not advanced | 12 h |
| Request Blocked: download error | qBittorrent reports an error | 10 min |
| Request Blocked: transfer | Radarr or Sonarr cannot copy it to the Synology | 30 min |
| Request Blocked: not in Jellyfin | On the Synology but not in Jellyfin | 2 h |

Requesters never see the technical cause. Their Tracker says "still looking for a copy" (Stalled), "delayed" (Failed) or "taking longer than usual" (Blocked). A torrent with no active peers is labelled "No peers", not qBittorrent's "stalled".

### Deciding a Request

Each new Pending Request is posted to **#requests** in the Operator's Guild, mentioning the Operator, with the poster, title, year, seasons, Requester and Size Summary. The Media page shows the same details and choices.

| Button | Radarr and Sonarr profile |
|---|---|
| Approve 1080p (highlighted) | `HD-1080p` |
| Approve 4K | `Ultra-HD` |
| Approve Any | `Any` (up to 4K in Radarr, up to 1080p in Sonarr) |
| Deny | none; asks for an optional reason first |

- The 1080p and 4K buttons carry their estimated size, such as "Approve 1080p · 385 GB".
- Every Approve is one tap, unless that quality is Too big; then Sentinel asks the Operator to confirm. `Any` has no estimate of its own, so it asks when 1080p is Too big.
- Profiles are matched by name. If one is missing, its button is disabled.
- Approving sets the quality in Seerr, then approves. If setting the quality fails, Sentinel does not approve, and says why. The update must repeat the Request's server, folder, tags, language profile and seasons, because Seerr overwrites them.
- After a decision made anywhere (Discord, the Dashboard or Seerr), the buttons are replaced by the outcome.
- The deny reason is kept by Sentinel, since Seerr has nowhere to store it.

### Size Summary

Shows the Operator how much video a Request holds and whether the Host can take it:

> **264 hours** · 16 seasons · 352 episodes · about 45 min each
> 🔴 **Too big:** about 385 GB in 1080p, 320 GB free

A movie shows its runtime in place of the first line.

- **Hours:** aired episodes requested × the show's typical runtime, so approximate. Unaired episodes are noted ("+4 still to air") but not counted.
- **Size:** hours × the average GB per hour of the Operator's existing files, kept separately for movies and shows and for 1080p and 4K, and recalculated daily. With fewer than 5 files to go on, the starting figures below are used.
- **Free space:** what is free on the disk holding the staging directory, less what unfinished torrents still need. Space on the Synology is watched (§5) but by choice doesn't affect the rating.
- **Rating:** the 1080p size as a share of that free space. Light is under 25%, Heavy is 25% to 75%, Too big is over 75%. Both limits are configurable.
- **Unknown runtime:** shows the episode count and "length unknown", with no size or rating.

The rating is cautious: it assumes the whole Request is on the disk at once, though files are normally cleared as they are copied to the Synology.

| Starting figures (measured December 2026) | 1080p | 4K |
|---|---|---|
| Shows | 1.5 GB/h (1,688 files) | 8.7 GB/h (20 files) |
| Movies | 4.3 GB/h (10 files) | 11 GB/h (9 files) |

### Messages to Requesters

- The **Request Tracker** is sent when the Request is first seen, then edited in place when the stage changes, and at most once a minute for progress.
- While downloading, the Request Tracker shows a rounded time left. For one torrent it is qBittorrent's estimate; for several it is all the data left divided by their combined speed. If any has no peers or an error, it says it can't tell yet. It covers the download only, not the copy to the Synology or Jellyfin's scan.
- While transferring, it says whether the copy is waiting, under way, or done and waiting for Jellyfin. A movie shows a percentage: what Radarr has written, from its open files in `/proc`, less what is still waiting in memory, compared with the size of the downloaded file. Sentinel must never check the size of the file on the Synology itself: over NFS that blocks until all pending writes are sent. A show counts the episodes left to copy.
- The **Ready Notice** is sent once, when the Request first becomes Ready. Its **Watch in Jellyfin** button opens the movie or show at the public Jellyfin address (`JELLYFIN_LINK`).
- Requests that Seerr approves automatically start at Approved.
- Someone with no linked Discord ID, or who can't be messaged, gets nothing; the Operator can still decide their Requests. "Can't be messaged" is shown beside their name in Settings.

### Requests that already exist

- Requests already decided when the feature is first turned on appear on the Media page only: no Alerts, Trackers or Ready Notices.
- Requests still Pending at that point are posted to #requests and handled as new.
- Linking someone's Discord ID later starts messages from their next Request.

### Dashboard

**Media page**, top to bottom:
1. **Needs your decision:** Pending Requests, with the choices above.
2. **Problems:** Failed, Stalled and Blocked Requests, with the cause, age and a link.
3. **qBittorrent:** every torrent, including those not from a Request; Request torrents also show the title and Requester. View-only, refreshed every few seconds while open.
4. **In progress:** all other approved Requests that are not Ready, with their stage.

**Settings, Media requests:**
- Separate switches for posting approvals to Discord and for messaging Requesters.
- The #requests channel.
- The wait for each problem.
- The Heavy and Too big limits.
- **Requesters:** every Seerr user, loaded automatically, with a Discord ID box and a **Send test message** button.

### Intervals and retention

| Item | Value |
|---|---|
| Request, queue and torrent polling | 30 s |
| Media page torrent refresh, while open | 5 s |
| Request history, messages and deny reasons | 1 year after the last change; open Requests are kept |

### Setup by the Operator

1. Put the Seerr, Radarr, Sonarr and Jellyfin API keys and the qBittorrent sign-in in `.env`.
2. Create #requests in the Operator's Guild.
3. Create a separate Guild for Requesters and invite Sentinel and each of them. Discord bots can reliably message only people they share a Guild with. Sentinel needs no channel permissions there, except View Channel, Send Messages and Embed Links in the Media Board's channel (§9).
4. Add each Requester's Discord ID in Settings and send a test message.
5. Optional: change Seerr's default quality from `Any` to `HD-1080p` for movies and shows. Requests that Seerr approves automatically, including the Operator's own, never reach the buttons and use that default.

## 17. Backups

`server-backup`, a root service outside this repository, backs up the Host. Sentinel controls and watches it through files (ADR-0007). The folder is `SENTINEL_BACKUP_DIR`, `/var/lib/server-backup` by default. Without it, the page says Backups are not installed and the Alert Rule stays quiet.

**Settings, Backups** has its own Save, because the choices go to the service, not to Sentinel's Settings:

| Control | Choices |
|---|---|
| How often | Every 6 or 12 hours, every night, twice a week (Sunday and Thursday nights), once a week |
| Start time, night | 04:00 and Sunday by default. A start before noon falls on the morning after the chosen night |
| Smart delay | Waits while anyone is on a game server or watching Jellyfin or Plex, for 1 to 12 hours at most (4 by default) or with no limit. An overdue Backup still raises an Alert |
| Pause | 1 to 30 days, or resume |
| Back up now | Ignores a pause and the smart delay. Asks first if people are online |

The service checks Jellyfin and Minecraft itself. Sentinel shares its own counts in `data/usage.json`, so players in other AMP games and people watching Plex hold a Backup too. The service takes the higher of the two counts, and ignores Sentinel's when it is over 3 minutes old. So while Sentinel is stopped, Plex does not hold a Backup.

**Overdue** means no good Backup for 1 day (every 6 h), 1.5 days (12 h), 2 days (nightly), 5 days (twice a week) or 9 days (weekly). The service works out the time; a pause stops the clock.

## 18. Home PC

Optional. The Operator's own computer, set with `SENTINEL_HOME_PC_NAME` and `SENTINEL_HOME_PC_MAC` in `.env`, and shown by that name. Without both, nothing about it appears.

**Condition.** Awake, Asleep or off, or Unknown. It comes from the device's Online field in `tailscale status`, which the Tailscale Service Check already reads every minute. Unknown means that Tailscale on the Host is not connected, does not list the device, or has not been checked lately. It is not a Watched Service: it raises no Alerts, has no uptime, and does not affect any Status, the Status Board's colour or Presence.

Measured in December 2026: Tailscale showed the PC as offline within 10 s of a shutdown and about 95 s of sleep, and as online 125 s after waking from shutdown (before anyone signed in) and 10 s after waking from sleep.

**Waking.** From the Dashboard's top bar, the Status Board's button or `/wake`. Each asks first, and only the Operator can use them. It is always offered, because the condition can be out of date, but less prominently while the PC looks Awake.

1. Three Wake on LAN packets are broadcast on `SENTINEL_LAN_IF`, a second apart.
2. The condition is checked every 5 s until the PC is Awake, for up to 5 minutes.
3. The result is shown where it was asked for, and in the top bar: for a minute if it worked, and for 10 minutes if it did not, or until the PC is Awake after all. It is also logged, but not in Reports.

If the PC already looked Awake, the packets are sent and the message says that the effect cannot be known. Only one Wake runs at a time, and a restart of Sentinel ends it.

## 19. Phones

Optional. The Operator's Android app reads and acts through the Dashboard's API over the tailnet, or through the Gate (§20). Alerts are sent to it through Firebase Cloud Messaging, so that they arrive without the tailnet (ADR-0010). Without both Firebase files in `.env`, this is off.

- **Adding a phone.** The app registers over the tailnet with an ID, a name, its Firebase address and a key it made. Up to 5 phones. The API never returns the address or the key.
- **What is sent.** Every Alert event: fired, escalated, reminder, acknowledged and resolved. The first three are urgent. The content is encrypted with AES-256-GCM and bound to the phone's ID.
- **Waiting.** Messages wait in the database, in a queue apart from Discord's, for up to a day. One may be sent twice rather than lost, and the app ignores an ID it has seen.
- **Maintenance** holds them as it does Discord's. Afterwards, what is still Firing is sent. Phones get no summary, so Alerts that came and went are left out.
- **Removing.** In Settings, Phones, or in the app. A phone that Firebase no longer knows is removed by itself.
- The Mention Policy is for Discord only. The app has its own choices for what buzzes.

## 20. The Gate

Optional. Lets a Paired Phone use Sentinel without the tailnet (ADR-0011). Without `SENTINEL_GATE_DIR`, this is off.

```
phone ── Funnel :443/phone ── Gate (own user, no network) ── Unix socket ── Sentinel
```

- **Pairing.** Over the tailnet only. The app sends two P-256 public keys, *daily* and *confirmed*, and a key for the answers. Up to 5 phones. It raises the *Phone paired* Alert.
- **A request** is `1 <phone> <strength> <signature>`, a line break, and JSON with `do`, `nonce`, `at` and what the action needs. The signature covers the phone, the strength and the JSON. At most 2 KB.
- **The Gate** checks the signature against the public keys Sentinel gives it, and passes the request on. Anything else gets the same empty 404.
- **Sentinel** checks the signature again. A request works once, which is remembered across restarts, and only within 90 s of its time. The answer is encrypted with AES-256-GCM and bound to that one request.

| Action | Signed with |
|---|---|
| To read: `view`, `recent`, `live`, `metrics`, `services`, `media`, `alerts`, `older` | either key |
| `acknowledge`, `snooze` (one subject), `unsnooze`, `tvSkip` | either key |
| `wake`, `decide`, `maintenance`, `snoozeRule` (a whole Alert Rule), `tvInstall` | *confirmed*, which the phone releases only after its screen lock |

- `view` gives what the app shows and no more. Pending updates are only counted, so that nobody learns which security updates are missing. The TV App (§22) is named only while there is an Offer or an install to show. The last 15 minutes of metrics (§3) are included, and `recent` gives those alone.
- The others that read each give one page of the Dashboard. There is none for Updates: the list, its commands and checking for more need the tailnet.
- **Closing it.** Turning off Funnel for `/phone`, or stopping the Gate's socket, leaves the Dashboard and Alerts as they are.
- **Removing a phone**, in Settings, Phones, or in the app, takes effect at once.

## 21. App updates

Sentinel hands new versions of the Android app to the Operator's phones.

- **Publishing.** `tools/publish.ps1` in the app's repository copies the APK and `app.json` (version, SHA-256, notes) to `data/app/` over SSH. `app.json` goes last, so a version is on offer only when it is all there.
- **Noticing.** The state the app reads names the version on offer, also through the Gate. The app compares it with its own.
- **Downloading** is over the tailnet only. The Gate does not carry it.
- **Trust.** The app checks the SHA-256, the package name and the version. Android refuses an APK that is not signed with the key of the app it replaces, so somebody who took over the Host could hold updates back but not forge one.
- Sentinel cannot install anything. Android asks on the phone.

## 22. TV App

Optional. Moonfin on the Operator's Samsung TV, set with `SENTINEL_TV_HOST` in `.env`. Without it, nothing about it appears. Sentinel finds new versions and gets them ready, and the Operator decides (ADR-0012).

**Checking.** Every day by default, or every week, every 2 weeks or once a month (30 days), chosen on the Updates page. "Check now" there includes it. A failed check is tried again after an hour and shown on the page; it raises no Alert.

1. The latest release is read from GitHub. Pre-releases are left out.
2. If it is newer than the version on the TV, its package is downloaded to `data/tv-app/`. Its SHA-256 must match GitHub's, and it must say that it is Moonfin in that version.
3. It is then an Offer: one message in the Alerts channel that mentions the Operator, and buttons on the Updates page.

**The version on the TV** is read from the TV once a day while it is on, whatever the schedule, so a version installed some other way is noticed. While the TV is off, what was last seen holds. Nothing is offered until it has been seen once, or if the app is not on the TV.

**Installing.** From the message, the Updates page or the phone app, after a confirmation. Through the Gate that is the phone's screen lock. The app's Overview shows an Offer; how often to check, and skipped versions, are on its Updates page, which needs the tailnet.

1. The confirmation warns if the TV is playing something from Jellyfin or Plex. Other apps cannot be seen, and it says so.
2. If the TV is off or not in Developer mode, it says that and stops. The Offer stays.
3. The package is signed and sent to the TV, and the TV is asked which version it now has. Only the right answer counts as installed. If the TV took the package but does not answer, that is what is shown, and it is asked again within 10 minutes while it is on.
4. The message and the page show the result. Known failures, such as a full TV, are explained.

One install runs at a time. If Sentinel restarts halfway, the install itself goes on, and the TV is asked for its version afterwards.

**Skipping** hides one version. The next is offered as usual, and the Updates page can offer a skipped one again.
