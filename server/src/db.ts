import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ENV, mergeSettings } from './config.ts'
import type { Settings, Status } from './types.ts'

fs.mkdirSync(path.dirname(ENV.dbPath), { recursive: true })
export const db = new DatabaseSync(ENV.dbPath)

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS check_results (
  service TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS check_results_service_ts ON check_results (service, ts);
CREATE TABLE IF NOT EXISTS uptime_hourly (
  service TEXT NOT NULL, hour INTEGER NOT NULL,
  up INTEGER NOT NULL DEFAULT 0, degraded INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0, unknown INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (service, hour)
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule TEXT NOT NULL, subject_key TEXT NOT NULL, severity TEXT NOT NULL,
  subject TEXT NOT NULL, value TEXT NOT NULL,
  started_at INTEGER NOT NULL, resolved_at INTEGER, acked_at INTEGER,
  discord_message_id TEXT, last_notified_at INTEGER
);
CREATE INDEX IF NOT EXISTS alerts_open ON alerts (resolved_at);
CREATE TABLE IF NOT EXISTS alert_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, alert_id INTEGER NOT NULL, type TEXT NOT NULL,
  mention INTEGER NOT NULL, queued_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS phone_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, alert_id INTEGER NOT NULL, type TEXT NOT NULL,
  mention INTEGER NOT NULL, queued_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS phones (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL, key TEXT NOT NULL,
  added_at INTEGER NOT NULL, last_sent_at INTEGER
);
CREATE TABLE IF NOT EXISTS remote_phones (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, daily TEXT NOT NULL, confirmed TEXT NOT NULL, reply_key TEXT NOT NULL,
  added_at INTEGER NOT NULL, last_used_at INTEGER
);
-- Requests from phones that have been carried out, so that none is carried out twice.
CREATE TABLE IF NOT EXISTS remote_used (id TEXT PRIMARY KEY, until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS subject_snoozes (
  rule TEXT NOT NULL, subject_key TEXT NOT NULL, subject TEXT NOT NULL, until INTEGER NOT NULL,
  PRIMARY KEY (rule, subject_key)
);
CREATE TABLE IF NOT EXISTS snoozes (rule TEXT PRIMARY KEY, until INTEGER NOT NULL);
INSERT OR IGNORE INTO subject_snoozes SELECT rule, '', '', until FROM snoozes;
DROP TABLE snoozes;
CREATE TABLE IF NOT EXISTS update_snapshots (ts INTEGER NOT NULL, source TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS volume_samples (mount TEXT NOT NULL, ts INTEGER NOT NULL, free_bytes INTEGER NOT NULL, total_bytes INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS volume_samples_mount_ts ON volume_samples (mount, ts);
CREATE TABLE IF NOT EXISTS metric_minutes (ts INTEGER PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS metric_hours (ts INTEGER PRIMARY KEY, minutes INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS media_requests (id INTEGER PRIMARY KEY, closed_at INTEGER, updated_at INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)

// ---------- key/value ----------

export function kvGet<T>(key: string): T | null {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
  return row ? (JSON.parse(row.value) as T) : null
}

export function kvSet(key: string, value: unknown): void {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
}

// ---------- settings ----------

let settings: Settings = mergeSettings(kvGet<Partial<Settings>>('settings'))
const settingsListeners = new Set<(s: Settings) => void>()

export function getSettings(): Settings {
  return settings
}

export function saveSettings(next: Settings): Settings {
  settings = mergeSettings(next)
  kvSet('settings', settings)
  for (const f of settingsListeners) f(settings)
  return settings
}

export function onSettings(f: (s: Settings) => void): void {
  settingsListeners.add(f)
}

// ---------- check results ----------

export function recordCheck(service: string, ts: number, status: Status, detail: string): void {
  db.prepare('INSERT INTO check_results (service, ts, status, detail) VALUES (?, ?, ?, ?)').run(service, ts, status, detail)
  const hour = Math.floor(ts / 3_600_000) * 3600
  db.prepare(
    `INSERT INTO uptime_hourly (service, hour, ${status}) VALUES (?, ?, 1)
     ON CONFLICT(service, hour) DO UPDATE SET ${status} = ${status} + 1`,
  ).run(service, hour)
}

export function lastCheck(service: string): { ts: number; status: Status; detail: string } | null {
  return (db.prepare('SELECT ts, status, detail FROM check_results WHERE service = ? ORDER BY ts DESC LIMIT 1').get(service) as
    | { ts: number; status: Status; detail: string }
    | undefined) ?? null
}

/**
 * Where a service stood when Sentinel last ran: its last result, when that Status began, and how many
 * checks in a row were Down, over how long. As while running, Unknown neither adds to those nor ends them.
 */
export function restoreCheck(service: string): { ts: number; status: Status; detail: string; since: number; downStreak: number; downMs: number } | null {
  const last = lastCheck(service)
  if (!last) return null
  const at = (where: string, ...args: string[]) =>
    (db.prepare(`SELECT ts FROM check_results WHERE service = ? AND ${where} ORDER BY ts DESC LIMIT 1`).get(service, ...args) as { ts: number } | undefined)?.ts ?? 0
  const since = db.prepare('SELECT MIN(ts) t FROM check_results WHERE service = ? AND ts > ?').get(service, at('status <> ?', last.status)) as { t: number }
  const down = db
    .prepare(
      `SELECT COUNT(*) n, SUM(CASE WHEN before = 'down' THEN ts - beforeTs END) ms FROM
       (SELECT ts, status, LAG(status) OVER (ORDER BY ts) before, LAG(ts) OVER (ORDER BY ts) beforeTs FROM check_results WHERE service = ? AND ts > ?)
       WHERE status = 'down'`,
    )
    .get(service, at("status IN ('up', 'degraded')")) as { n: number; ms: number | null }
  return { ...last, since: since.t, downStreak: down.n, downMs: down.ms ?? 0 }
}

const RANK: Record<Status, number> = { up: 0, unknown: 1, degraded: 2, down: 3 }

/** Worst Status per half-hour slot over the last 24 h, oldest first. */
export function timeline(service: string, now = Date.now()): Status[] {
  const slot = 1_800_000
  const end = Math.ceil(now / slot) * slot
  const start = end - 48 * slot
  const rows = db.prepare('SELECT ts, status FROM check_results WHERE service = ? AND ts >= ?').all(service, start) as { ts: number; status: Status }[]
  const out: (Status | null)[] = Array(48).fill(null)
  for (const r of rows) {
    const i = Math.floor((r.ts - start) / slot)
    if (i < 0 || i > 47) continue
    const cur = out[i]
    if (cur === null || RANK[r.status] > RANK[cur]) out[i] = r.status
  }
  return out.map((s) => s ?? 'unknown')
}

/** Share of checks that were Up or Degraded (the service was serving) over `days`. */
export function uptimePct(service: string, days: number, now = Date.now()): number | null {
  const since = Math.floor(now / 1000) - days * 86400
  const r = db
    .prepare('SELECT SUM(up) u, SUM(degraded) g, SUM(down) d FROM uptime_hourly WHERE service = ? AND hour >= ?')
    .get(service, since) as { u: number | null; g: number | null; d: number | null }
  const total = (r.u ?? 0) + (r.g ?? 0) + (r.d ?? 0)
  if (!total) return null
  return (100 * ((r.u ?? 0) + (r.g ?? 0))) / total
}

// ---------- volume samples ----------

export function recordVolume(mount: string, ts: number, free: number, total: number): void {
  db.prepare('INSERT INTO volume_samples (mount, ts, free_bytes, total_bytes) VALUES (?, ?, ?, ?)').run(mount, ts, free, total)
}

export function volumeSamples(mount: string, sinceMs: number): { ts: number; free: number }[] {
  return db
    .prepare('SELECT ts, free_bytes free FROM volume_samples WHERE mount = ? AND ts >= ? ORDER BY ts')
    .all(mount, sinceMs) as { ts: number; free: number }[]
}

export function lastVolumeSample(mount: string): { free: number; total: number; at: number } | null {
  return (db.prepare('SELECT free_bytes free, total_bytes total, ts at FROM volume_samples WHERE mount = ? ORDER BY ts DESC LIMIT 1').get(mount) as { free: number; total: number; at: number } | undefined) ?? null
}

// ---------- retention (see docs/spec.md §11) ----------

/** Hourly metrics, hourly uptime, hourly free space and Alerts are kept for good. */
export function prune(now = Date.now()): void {
  const day = 86_400_000
  db.prepare('DELETE FROM check_results WHERE ts < ?').run(now - 30 * day)
  db.prepare('DELETE FROM update_snapshots WHERE ts < ?').run(now - 90 * day)
  // Down to one an hour once the Fill Forecast no longer needs them. Older ones have been done already.
  db.prepare('DELETE FROM volume_samples WHERE ts >= ?1 AND ts < ?2 AND rowid NOT IN (SELECT MIN(rowid) FROM volume_samples WHERE ts >= ?1 AND ts < ?2 GROUP BY mount, ts / 3600000)').run(
    Math.floor((now - 120 * day) / 3_600_000) * 3_600_000,
    Math.floor((now - 8 * day) / 3_600_000) * 3_600_000,
  )
  db.prepare('DELETE FROM media_requests WHERE closed_at IS NOT NULL AND closed_at < ?').run(now - 365 * day)
  db.prepare('DELETE FROM alert_outbox WHERE queued_at < ?').run(now - 7 * day)
  db.prepare('DELETE FROM phone_outbox WHERE queued_at < ?').run(now - day)
  db.prepare('DELETE FROM subject_snoozes WHERE until < ?').run(now)
  db.prepare('DELETE FROM metric_minutes WHERE ts < ?').run(Math.floor((now - 8 * day) / 1000))
}
