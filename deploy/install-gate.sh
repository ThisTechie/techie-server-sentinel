#!/bin/sh
# Installs or updates the Gate (README, "Phone without Tailscale"). Run as: sudo deploy/install-gate.sh
# It publishes nothing. That is a separate step, printed at the end.
set -eu

operator=${SUDO_USER:-}
if [ "$(id -u)" != 0 ] || [ -z "$operator" ] || [ "$operator" = root ]; then
  echo "Run this with sudo, from the account that Sentinel runs as." >&2
  exit 1
fi
here=$(cd "$(dirname "$0")" && pwd)
gate=$here/../server/dist/gate.js
[ -f "$gate" ] || { echo "Build the server first: (cd server && npm ci && npm run build)" >&2; exit 1; }
[ -x /usr/bin/node ] || { echo "/usr/bin/node was not found" >&2; exit 1; }
case $(readlink -f /usr/bin/node) in /home/* | /root/*)
  echo "/usr/bin/node is in a home folder, which the Gate cannot read. Install Node for the whole system." >&2
  exit 1 ;;
esac

id sentinel-gate >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin sentinel-gate

# Owned by root, so that neither the Gate nor Sentinel can change what runs.
install -d -o root -g root -m 0755 /usr/local/lib/techie-sentinel-gate
install -o root -g root -m 0644 "$gate" /usr/local/lib/techie-sentinel-gate/gate.mjs
# Sentinel writes here. The Gate can only read, and connect to Sentinel's socket.
install -d -o "$operator" -g sentinel-gate -m 2750 /var/lib/techie-sentinel-gate

install -o root -g root -m 0644 "$here/techie-sentinel-gate.socket" "$here/techie-sentinel-gate.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable techie-sentinel-gate.socket
systemctl stop techie-sentinel-gate.service
systemctl restart techie-sentinel-gate.socket

# The first connection starts it, inside its sandbox. An unsigned request has to be refused.
if ! timeout 15 /usr/bin/node -e '
  require("http").get({ socketPath: "/run/techie-sentinel-gate.sock", path: "/" }, (r) => process.exit(r.statusCode === 404 ? 0 : 1)).on("error", () => process.exit(1))'; then
  systemctl stop techie-sentinel-gate.socket techie-sentinel-gate.service
  echo "The Gate did not answer as it should, so it was stopped. Its log:" >&2
  journalctl -u techie-sentinel-gate.service -n 20 --no-pager >&2
  exit 1
fi
echo "The Gate is running, and refuses unsigned requests."

cat <<'EOF'

The Gate is installed, but not published yet. Next:
1. Add this line to Sentinel's .env, then restart Sentinel as yourself:
     SENTINEL_GATE_DIR=/var/lib/techie-sentinel-gate
2. In the Dashboard, under Settings, Public exposure, approve :443/phone and save.
3. sudo tailscale funnel --bg --https=443 --set-path=/phone unix:/run/techie-sentinel-gate.sock
EOF
