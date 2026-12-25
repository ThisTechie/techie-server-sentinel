# The Dashboard is published only via `tailscale serve` and authorised by Tailscale identity

> Changed by ADR-0008: Sentinel now listens on a Unix socket instead of 127.0.0.1.

Sentinel's HTTP server binds to 127.0.0.1 only; `tailscale serve` publishes it as HTTPS at the Host's tailnet name (`SENTINEL_TAILNET_NAME`). Sentinel trusts the `Tailscale-User-Login` header that `tailscale serve` injects and admits only the configured Operator login, so there is no separate password. Alternatives rejected: binding to the tailnet IP with no auth (any tailnet device, including shared nodes and the Synology, could change settings) and adding a password login (extra secret to manage, no TLS without cert work).

Consequence: because the identity header is trusted, Sentinel must never listen on a non-loopback interface; otherwise anyone could forge the header.

The Host already uses Tailscale Funnel to publish Jellyfin (`:443/jellyfin`) and Seerr (`:8443`) to the public internet, and `:8444` serves another tailnet-only app. Sentinel therefore gets its own tailnet-only port (`:8445`) and must never be mounted under a funnelled port. At startup Sentinel checks `tailscale funnel status` and refuses to serve, raising a Critical Alert, if its port is funnelled.
