# ThisTechie AI exposes a `/healthz` endpoint rather than Sentinel reading its database

To report ThisTechie AI as Degraded during a Classifier Outage, Sentinel needs that bot's internal health. Rather than reading ThisTechie AI's SQLite database read-only (zero change there, but couples Sentinel to a foreign schema), ThisTechie AI gains a small loopback-only `/healthz` JSON endpoint on its existing dashboard server. This is a change to the sibling project and becomes a contract both must honour.
