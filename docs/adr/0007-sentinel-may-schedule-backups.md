# Sentinel may schedule Backups, but never runs or reads them

The Host is backed up by `server-backup`, a separate root service, because only root can read every app's data. The Operator wants to control it from the Dashboard. Sentinel has no root access (ADR-0003), so it only leaves choices in a folder the service reads: `settings.json` and `run-now` in `/var/lib/server-backup/control`. The service publishes `status.json`, and Sentinel shows it and raises an Alert when a Backup is overdue or damaged. This is the second opt-in after ADR-0006.

The service treats everything Sentinel writes as untrusted and accepts only known values. Sentinel can therefore change when Backups run, pause them for up to 30 days, or start one. It cannot read, delete or permanently switch off Backups, choose what they contain, or learn their password.

## Considered

- **A sudoers entry for Sentinel to start the service.** Rejected: it breaks ADR-0003, and a folder does the same with no privilege at all.
- **Keeping the schedule in Sentinel's own Settings.** Rejected: Backups must keep running on the last chosen schedule when Sentinel is down.

## Consequences

Someone who took over the Dashboard could delay Backups by pausing them again and again. The Dashboard shows a pause, but no Alert is raised during one.
