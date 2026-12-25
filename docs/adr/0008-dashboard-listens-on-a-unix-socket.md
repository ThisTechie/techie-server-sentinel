# The Dashboard listens on a Unix socket, not on 127.0.0.1

Sentinel trusts the `Tailscale-User-Login` header (ADR-0004). On `127.0.0.1` that header could come from anything on the Host, not only from `tailscale serve`: any local user, and any container with host networking, such as the AMP game server, which runs mods and plugins written by strangers. One forged header was enough to approve Requests, change settings or start a Backup.

Sentinel now listens on a Unix socket in its own runtime directory (`SENTINEL_SOCKET`, set by the systemd unit). The directory is mode 0700 and the socket 0600, so only the Operator's user and root can connect. `tailscaled` runs as root and publishes the socket with `tailscale serve --https=8445 unix:<path>`.

Alternatives rejected: a shared secret between `tailscale serve` and Sentinel (it cannot add one), asking `tailscaled` who is connecting (it sees only the proxy's own local connection), and moving AMP off host networking (it needs many ports, and other local users would remain).

Consequences:

- **A socket alone does not keep local programs out.** If the Host is signed in to Tailscale as the Operator, any program on it that opens the published address is given the Operator's login by `tailscale serve` itself. The socket stops forged headers; keeping untrusted programs, such as game servers, from connecting to the Host's Tailscale address is the firewall's job. Refusing requests that come from the Host itself was considered, but the Operator could then not open the Dashboard on the Host.
- Over a socket, `tailscale serve` sends `Host: localhost` and puts the requested address in `X-Forwarded-Host`, so Sentinel checks that instead. It is trusted for the same reason as the login header.
- Tailscale lets only root publish a socket, so installing Sentinel needs sudo once. While a socket is published, every other `tailscale serve` or `tailscale funnel` change on the Host needs sudo as well. Sentinel itself still needs none (ADR-0003).
- Processes of the Operator's own user can still connect. They could already read `.env` and the database.
- Development (`SENTINEL_DEV=1`) still uses `127.0.0.1`, with no login.
