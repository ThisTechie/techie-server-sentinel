# Techie Server Sentinel — Specification

Status: agreed design, pre-implementation (December 2026).
Vocabulary follows [CONTEXT.md](../CONTEXT.md); decisions are recorded in [docs/adr](adr/). Where this spec and an ADR disagree, the ADR wins and this spec should be fixed.

## 1. Purpose

Sentinel watches one Host (a Dell OptiPlex 3000 mini PC running Ubuntu) and tells its Operator about:

- hardware and resource health, live and historical;
- the Status of every Watched Service;
- Volume free space and the Network Mount's connectivity;
- Pending Updates, Security Updates and Reboot Required;
- any Public Exposure the Operator has not approved.

It reports through a tailnet-only web **Dashboard** and its own **Discord bot** in the Operator's dedicated Guild.

### Non-goals

- **No remediation.** Sentinel never restarts services, applies updates or changes configuration on the Host (ADR-0003). It may gain opt-in actions later.
- **No collection of its own metrics.** Netdata is the metrics source (ADR-0001).
- **No multi-host or multi-user support.** There is one Host and one Operator.
- **No free-space monitoring of the Synology.** Only its connectivity is watched.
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
│  Web server (127.0.0.1 only) ── REST + live stream ── React UI      │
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
- **One process.** A systemd user unit (`techie-server-sentinel.service`) runs it with `Restart=always`. It also pings a healthchecks.io dead-man's switch every minute, so the Operator still hears about it if Sentinel itself dies.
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
| Containers | CPU, memory, network, and restart count per container |
| Host | Uptime, last boot time, kernel version |

- **Live view:** the Dashboard streams 1-second samples, relayed by the server from Netdata over SSE or WebSocket.
- **History:** Sentinel averages the live samples into one-minute buckets and keeps them in SQLite for 7 days, because Netdata keeps no per-thread CPU or gluetun tunnel history.
- **If Netdata is unreachable:** the Dashboard shows "No live metrics" and the *Netdata unreachable* Alert Rule fires.

## 4. Watched Services and Service Checks

A Service Check produces a Check Result with a Status (Up, Degraded, Down or Unknown) and a one-line detail. A Watched Service raises Down after **3 consecutive failed checks**. A check that cannot run returns Unknown and never counts as Down.

A Service Group shows the worst Status of its members, ranked Down, then Degraded, then Unknown, then Up. Alerts are always raised against individual services, never against a group.

| Group | Watched Service | Check |
|---|---|---|
| Network | Tailscale | `tailscale status`: backend Running, Host online |
| Network | Funnel | Funnel configuration compared with the list of Approved Exposures (§7) |
| Media stack | gluetun (**Critical Service**) | Container running and healthy. Its VPN exit IP, read from gluetun's control API, must differ from the home IP. The home IP is detected each check by asking a public IP-echo service from outside the VPN; if that lookup fails, the leak check is Unknown. |
| Media stack | qbittorrent | Container running and healthy. Traffic goes through gluetun. |
| Media stack | prowlarr, flaresolverr, sonarr, radarr, bazarr, seerr, deunhealth | Container running and healthy (if a healthcheck is defined). Degraded if it restarted 3 or more times in 1 h. |
| Media servers | Plex | systemd unit active, and an HTTP request to :32400 succeeds |
| Media servers | Jellyfin | systemd unit active, and an HTTP request to :8096 succeeds |
| Media servers | Techie Downloader | Container running and healthy, and `GET 127.0.0.1:8447/healthz` succeeds. Degraded if it reports a problem: the Premium sign-in needs renewing, a yt-dlp update failed, or storage is full. |
| Game | AMP | Container up, and its panel answers HTTP |
| Game | playit | systemd unit active |
| Host services | Samba | `smbd` and `nmbd` active |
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
- **Fill Forecast:** a linear extrapolation of the last 7 days of Volume samples. The rule warns if the Volume will be full within 3 days.
- **Network Mount** (the Synology): checked for connectivity only. Mount options are left as they are.

## 6. Updates

| Update Source | How | Default interval |
|---|---|---|
| apt | Simulated upgrade, flagging Security Updates. Also reads `/var/run/reboot-required`. | 6 h |
| Firmware | `fwupdmgr get-updates` | 24 h |
| snap | `snap refresh --list` | 24 h |
| Container images | Compare the running image digest with the registry's latest | 24 h |
| Tailscale, Netdata | Compare the installed version with the latest release | 24 h |

These are observe-only. Sentinel never applies an update.

**How to update.** Each Pending Update has an info button that shows the commands to apply it by hand, with a Copy button and notes on side effects. Each Update Source with more than one update also gets an "Update all" command. Commands are built in `server/src/howto.ts`:

| Update Source | Command |
|---|---|
| apt | `sudo apt update`, then `sudo apt install --only-upgrade <package>`; for all at once, `sudo apt full-upgrade` |
| Firmware | `sudo fwupdmgr refresh`, then `sudo fwupdmgr update <device id>`; applied at the next reboot |
| snap | `sudo snap refresh <names>` (optional, since snapd refreshes on its own) |
| Container images | `cd <compose dir> && docker compose pull <service> && docker compose up -d <service> <dependents>`, from the container's Compose labels. Containers sharing its network (qbittorrent on gluetun) are recreated with it. Containers not started by Compose (AMP) get no command. |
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
- The Operator can **Snooze** an Alert Rule until a chosen time. A Snoozed rule fires no new Alerts.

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
| Watched Service Down | 3 failed checks in a row | Warning (Critical for Critical Services) | — |
| Watched Service Degraded | Degraded (except ThisTechie AI) | Info | 10 min |
| gluetun IP leak | VPN exit IP matches home IP | Critical | immediate |
| Volume free space | below the Volume's thresholds | Warning or Critical, per threshold | 5 min |
| Fill Forecast | full within 3 days | Warning | — |
| Drive health | SMART warning, or any media error | Critical | immediate |
| Security updates pending | for more than 24 h | Warning | — |
| Reboot Required | for more than 3 days | Warning | — |
| Firmware update available | any | Info | — |
| Unapproved Public Exposure | Funnel publishes something not approved | Critical | immediate |
| Netdata unreachable | no metrics | Critical | 2 min |

**ThisTechie AI exception.** By default, ThisTechie AI raises Alerts only when it is Down. Its Degraded state (an Outage) shows on the Dashboard only, because the bot already reports Outages itself.

## 9. Discord bot

- **Guild:** the Operator's dedicated Guild.
- **Who can use it:** commands and button presses are accepted only from the configured Operator Discord user ID. Everyone else is ignored.

| Channel | Content |
|---|---|
| #alerts | One message per Alert: Severity, rule, detail, and a link to the Dashboard. Each has **Acknowledge** and **Snooze** buttons (1 h, 4 h, 24 h). Resolved Alerts are posted as replies. |
| #reports | A daily Report at 09:00 and a weekly Report on Mondays |
| #status | The **Status Board**: a single message, edited in place every minute, showing every Service Group and Watched Service |

**Report contents.** Each section can be toggled in Settings: Service uptime, Alerts raised, resource peaks, Storage and Fill Forecasts, and Pending Updates.

**Slash commands** (confirmed):

| Command | Does |
|---|---|
| `/status` | Current Status of every Service Group, plus headline metrics |
| `/report [daily\|weekly]` | Posts a Report now |
| `/alerts` | Lists Firing Alerts |
| `/ack <alert>` | Acknowledges an Alert |
| `/snooze <rule> <duration>` | Snoozes an Alert Rule |
| `/updates` | Lists Pending Updates, highlighting Security Updates |

## 10. Dashboard

**Access** (ADR-0004):
- Served only through `tailscale serve` at `https://<SENTINEL_TAILNET_NAME>:8445`. The HTTP server binds to 127.0.0.1 only.
- Requests are authorised by the `Tailscale-User-Login` header, and only the configured `SENTINEL_OPERATOR_LOGIN` is allowed in. There is no password.

**Pages.** These match the approved mockup in `web/`:

1. **Overview**
   - The service **schematic**: the Host with its Service Groups and services, shown with Status lamps. gluetun and qbittorrent are drawn connected, to show that qbittorrent's traffic runs through gluetun.
   - Temperatures with sparklines, fan, Storage bars with the Fill Forecast, and live CPU, Memory and Network charts.
   - Firing Alerts, an Updates summary, and Host info.
2. **Metrics:** charts for every metric in §3, with a range picker (15 m, 1 h, 6 h, 24 h, 7 d) and threshold lines drawn from the Alert Rules.
3. **Services:** every service with its Status, last-check detail, 30-day uptime and a 24-hour status strip.
4. **Alerts:** Firing and Resolved Alerts, with Acknowledge and Snooze.
5. **Updates:** Pending Updates grouped by Update Source, with Security Updates and Reboot Required highlighted. An info button on each shows how to apply it (§6).
6. **Settings:**
   - Alert rules, Notifications (Mention Policy, reminders, Discord channels and Operator ID), and Reports.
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
| Hourly uptime rollups | 1 year |
| Alerts | 1 year |
| Update snapshots | 90 days |
| Volume samples | 90 days |
| Settings | indefinitely |

## 12. Default check intervals

| Check | Interval |
|---|---|
| Service Checks | 60 s |
| Synology connection | 60 s, with a 5 s timeout per step |
| Funnel exposure | 5 min |
| SMART | 1 h |
| apt | 6 h |
| Other Update Sources | 24 h |
| Status Board edit | 60 s |

All intervals are configurable in Settings.

## 13. Dependencies on other work

- **ThisTechie AI `/healthz`** (ADR-0005): a loopback-only JSON endpoint on that bot's existing dashboard server (`127.0.0.1:8787`), returning at least whether the bot is running and any open Outage. This is a change in `~/projects/thistechie-ai`.
- **Techie Downloader `/healthz`**: a loopback-only JSON endpoint (`127.0.0.1:8447`) returning `status`, `problems` and `yt_dlp`. It lives in `~/projects/techie-downloader`.
- **Host setup** (no sudo): the systemd user unit in `deploy/`, and `tailscale serve --https=8445` pointing at `127.0.0.1:5199`. See the README.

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
