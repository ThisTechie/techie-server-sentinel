# Techie Server Sentinel

Watches a home server (the Host): hardware, temperatures, Watched Services, storage, updates and Tailscale Funnel exposure. It reports through a Dashboard (tailnet only) and its own Discord bot. It also follows media Requests from Seerr to Jellyfin. It only observes, with four exceptions: through it the Operator can approve or deny Seerr Requests (ADR-0006), schedule Backups (ADR-0007), wake their PC (ADR-0009) and update Moonfin on their TV (ADR-0012).

- Design: [docs/spec.md](docs/spec.md), language: [CONTEXT.md](CONTEXT.md), decisions: [docs/adr/](docs/adr/)
- Dashboard: https://your-host.your-tailnet.ts.net:8445 (set by SENTINEL_TAILNET_NAME)

## Layout

- `server/`: Node + TypeScript backend (HTTP API, live stream, checks, alert engine, Discord bot). Compiled with `tsc` to `server/dist`.
- `web/`: React + Vite Dashboard, built to `web/dist` and served by the backend.
- `deploy/`: the systemd user unit, and the units and install script for the Gate.
- `data/`: SQLite database (created on first run, not committed).

## Requirements

Node 22.5 or later (uses `node:sqlite`), Netdata on :19999, and the user in the `docker` group. No sudo is needed (ADR-0003), except to publish the Dashboard and to install the Gate.

## Install or update

```sh
cd ~/projects/techie-server-sentinel
cp -n .env.example .env && chmod 600 .env      # then fill in DISCORD_TOKEN
(cd server && npm ci && npm run build)
(cd web && npm ci && npm run build)
cp deploy/techie-server-sentinel.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now techie-server-sentinel
```

After changing code, rebuild and run `systemctl --user restart techie-server-sentinel`. Logs: `journalctl --user -u techie-server-sentinel -f`.

The Dashboard is published on the tailnet only by:

```sh
sudo tailscale serve --bg --https=8445 unix:$XDG_RUNTIME_DIR/techie-server-sentinel/dashboard.sock
```

Tailscale lets only root publish a socket. While one is published, every later `tailscale serve` or `tailscale funnel` change on the Host needs sudo too.

The Dashboard listens on that Unix socket rather than on a port, so nothing else on the Host can forge the Operator's login (ADR-0008). If the Host is signed in to Tailscale as the Operator, programs on it can still open the published address and get in. Use the Host's firewall to block any you don't trust, by account. For development, `SENTINEL_DEV=1` listens on `127.0.0.1:5199` instead, with no login.

Never use `tailscale funnel` for this port. If Funnel ever publishes it, Sentinel refuses all requests and raises a Critical Alert.

## Discord bot

1. Create an application at https://discord.com/developers/applications, add a bot, and copy its token into `.env` as `DISCORD_TOKEN`.
2. Invite it with the `bot` and `applications.commands` scopes and the Send Messages, Embed Links and Read Message History permissions.
3. Restart Sentinel, then in Settings, Notifications, pick the Guild, save, then pick the Alerts, Reports and Status Board channels and enter your Discord user ID.

## Media requests

Sentinel follows Requests from Seerr through qBittorrent to Jellyfin, on the Media page and in Discord ([spec §16](docs/spec.md)).

1. Add these to `.env`:

   | Setting | Where to find it |
   |---|---|
   | `SEERR_API_KEY` | Seerr: Settings, General |
   | `RADARR_API_KEY`, `SONARR_API_KEY` | Each app: Settings, General, Security |
   | `JELLYFIN_API_KEY` | Jellyfin: Dashboard, API Keys. Create one for Sentinel |
   | `QBITTORRENT_USER`, `QBITTORRENT_PASSWORD` | Your qBittorrent Web UI sign-in |

2. Create a requests channel in your Guild, restart Sentinel, then pick the channel in Settings, Media requests.
3. Create a separate Guild for Requesters. Invite Sentinel and each Requester. To show them the Media Board, give Sentinel View Channel, Send Messages and Embed Links in one channel there, then pick it in Settings, Media requests.
4. In Settings, Media requests, enter each person's Discord user ID, press Send test message, and save.
5. Optional: in Seerr's Radarr and Sonarr settings, change the default quality from `Any` to `HD-1080p`. Requests that Seerr approves by itself, such as an admin's, use that default.

The first run with `SEERR_API_KEY` set marks every Request already decided as backlog: shown on the page, with no Alerts or messages.

## Who is on

Overview shows whether anyone is watching Jellyfin or Plex or playing on an AMP server, and Backups can wait for them.

**Jellyfin** uses the key from Media requests.

**Plex** needs its token in `.env` as `PLEX_TOKEN`, then a restart of Sentinel. The server keeps its own in `Preferences.xml`, as `PlexOnlineToken`. Plex has no token that may only look: this one can do anything on the Plex server. Sentinel uses it only to ask the Host's own Plex who is watching, and never shows it. Without it, Plex is left out.

**Players.** AMP only tells a signed-in account, so create one for Sentinel:

1. In AMP, add a user such as `sentinel` with a password of its own and two-factor sign-in off. Under its permissions, All Instances, allow only Manage for each game server. Do the same for every server you add later.
2. Put its name and password in `.env` as `AMP_USER` and `AMP_PASSWORD`, then restart Sentinel.

Without the account, only Minecraft servers are counted. A few AMP games don't report players at all.

## Home PC

Sentinel can show whether a PC on the home network is awake, and wake it with Wake on LAN from the top bar, the Status Board or `/wake`.

1. Turn on Wake on LAN in the PC's network adapter settings and, to wake it from shutdown, in its BIOS.
2. Sign the PC in to the Host's tailnet. Check that it shows as online there before anyone signs in to Windows; if not, turn on "Run unattended" in Tailscale on the PC.
3. Set `SENTINEL_HOME_PC_NAME`, `SENTINEL_HOME_PC_MAC` and `SENTINEL_LAN_IF` in `.env`, then restart Sentinel.

Wake on LAN does not cross routers, so the Host must be on the same network as the PC.

## TV

Sentinel can tell you about new versions of [Moonfin](https://github.com/Moonfin-Client/Smart-TV) for a Samsung TV (2017 or later), and install them when you press a button ([spec §22](docs/spec.md)). It needs `unzip` on the Host, to check each package (`sudo apt install unzip`).

1. On the TV, open Apps, press 1 2 3 4 5, turn Developer mode on, enter the Host's address, and restart the TV.
2. Reserve the TV's address in your router, then set it as `SENTINEL_TV_HOST` in `.env` and restart Sentinel.
3. Moonfin must already be on the TV, signed with the certificate Sentinel uses: the one in the `ghcr.io/georift/install-jellyfin-tizen` image.

Choose how often to check on the Updates page. The first use downloads Samsung's tools, a 2.7 GB image. Keep a backup of `data/tv-app/signing`: without that certificate, Moonfin has to be deleted from the TV before it can be updated.

## Phone

Sentinel can send Alerts to its Android app, which also buzzes a Fitbit Air. They arrive with Tailscale off, through Firebase, encrypted so that Google cannot read them ([ADR-0010](docs/adr/0010-alerts-reach-phones-through-firebase.md)).

1. At https://console.firebase.google.com, create a project. It is free, and Google Analytics is not needed.
2. Add an Android app to it with the package name `com.thistechie.sentinel`, and download `google-services.json`. Skip the steps about changing the app.
3. In Project settings, Service accounts, press Generate new private key.
4. Copy both files to the Host, outside this repository, and run `chmod 600` on them. Set `SENTINEL_FCM_CLIENT` to the first and `SENTINEL_FCM_SERVICE_ACCOUNT` to the second in `.env`, with full paths, then restart Sentinel.
5. On the phone, with Tailscale on, open the app's Server tab and enter the Dashboard's address. Then turn on Alerts in its settings and send a test.

Settings, Phones lists the phones and can remove one, for example if it is lost.

## Phone without Tailscale

The app can also use Sentinel with the VPN off, through the Gate: a small separate program, published with Funnel, that only passes on what a paired phone has signed ([ADR-0011](docs/adr/0011-paired-phones-get-in-through-a-gate.md)). The Dashboard itself stays on the tailnet. The phone needs Android 11 or later and a screen lock.

1. Build the server, then install the Gate. The script tests it, and publishes nothing:

   ```sh
   sudo deploy/install-gate.sh
   ```

2. Add `SENTINEL_GATE_DIR=/var/lib/techie-sentinel-gate` to `.env`, then restart Sentinel.
3. In the Dashboard, under Settings, Public exposure, approve `:443/phone` and save. Without this, publishing it raises a Critical Alert.
4. Publish it:

   ```sh
   sudo tailscale funnel --bg --https=443 --set-path=/phone unix:/run/techie-sentinel-gate.sock
   ```

5. On the phone, with Tailscale on, open the app's server settings and turn on Use without Tailscale. An Alert says that the phone was paired. Then turn Tailscale off and try it.

To close the Gate, run `sudo tailscale funnel --https=443 --set-path=/phone off`. The app then needs Tailscale again, and nothing else changes. Don't use `tailscale funnel reset`, which also closes everything else.

After an update that changes `server/src/gate.ts` or the Gate's files in `deploy/`, build and run the script again.

## Updates to the app

When a new version of the app is put in `data/app/`, the app's Server tab offers it. Publish one from the PC that builds it, with `tools/publish.ps1` in the app's repository. The download needs Tailscale.

## Development

```sh
(cd server && npm run dev)     # API on 127.0.0.1:5199, relaxed Host and login checks
(cd web && npm run dev)        # Vite on 127.0.0.1:5198, proxies /api to 5199
(cd server && npm test)          # compiles to dist-test, so it is safe while the service runs
```

Before `npm run dev`, stop the service (`systemctl --user stop techie-server-sentinel`) since dev uses the same port and compiles to `dist`, which the service runs from.
