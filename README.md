# Techie Server Sentinel

Watches a home server (the Host): hardware, temperatures, Watched Services, storage, updates and Tailscale Funnel exposure. It reports through a Dashboard (tailnet only) and its own Discord bot. It only observes; it never changes the Host.

- Design: [docs/spec.md](docs/spec.md), language: [CONTEXT.md](CONTEXT.md), decisions: [docs/adr/](docs/adr/)
- Dashboard: https://your-host.your-tailnet.ts.net:8445 (set by SENTINEL_TAILNET_NAME)

## Layout

- `server/`: Node + TypeScript backend (HTTP API, live stream, checks, alert engine, Discord bot). Compiled with `tsc` to `server/dist`.
- `web/`: React + Vite Dashboard, built to `web/dist` and served by the backend.
- `deploy/`: the systemd user unit.
- `data/`: SQLite database (created on first run, not committed).

## Requirements

Node 22.5 or later (uses `node:sqlite`), Netdata on :19999, and the user in the `docker` group. No sudo is needed (ADR-0003).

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
tailscale serve --bg --https=8445 http://127.0.0.1:5199
```

Never use `tailscale funnel` for this port. If Funnel ever publishes it, Sentinel refuses all requests and raises a Critical Alert.

## Discord bot

1. Create an application at https://discord.com/developers/applications, add a bot, and copy its token into `.env` as `DISCORD_TOKEN`.
2. Invite it with the `bot` and `applications.commands` scopes and the Send Messages, Embed Links and Read Message History permissions.
3. Restart Sentinel, then in Settings, Notifications, pick the Guild, save, then pick the Alerts, Reports and Status Board channels and enter your Discord user ID.

## Development

```sh
(cd server && npm run dev)     # API on 127.0.0.1:5199, relaxed Host and login checks
(cd web && npm run dev)        # Vite on 127.0.0.1:5198, proxies /api to 5199
(cd server && npm test)
```

Stop the service first (`systemctl --user stop techie-server-sentinel`) since dev uses the same port.
