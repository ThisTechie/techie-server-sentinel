# Sentinel may approve or deny Seerr Requests, and changes nothing else

ADR-0003 makes Sentinel observe-only and leaves room for explicit opt-ins. This is the first: the Operator can approve a Request (choosing its quality) or deny it from Discord or the Dashboard, and Sentinel carries that out in Seerr. Everything else stays read-only: Sentinel sends no commands to Radarr, Sonarr, qBittorrent or Jellyfin. For a Failed, Stalled or Blocked Request it raises an Alert with links, and the Operator fixes it in those apps.

## Considered

A button to retry a Failed Request or search again for a Stalled one. Rejected for now: a repeat search usually finds the same nothing, while the interactive search in Radarr and Sonarr shows what was rejected and lets the Operator choose a release. It would also have meant write access to two more apps.

## Consequences

The limit is enforced by Sentinel's own code, not by the credentials: the API keys for Seerr, Radarr and Sonarr all grant full control of those apps. The keys therefore live only in `.env`, and only the Operator can approve or deny: by Discord user ID in Discord, and by Tailscale login on the Dashboard (ADR-0004).
