# Host metrics come from Netdata, not our own collectors

Netdata already runs on the Host and samples CPU, RAM, temperatures, disks, network and containers per-second with retained history. Sentinel reads metrics from Netdata's REST API rather than collecting them itself (e.g. via systeminformation/lm-sensors), and focuses on what Netdata does not do: Service Checks, update checks, alerting through Discord, and a unified Dashboard. Netdata is therefore itself a watched dependency — if it is down, Sentinel has no live metrics and must say so.
