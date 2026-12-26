import { db } from './db.ts'
import { onSample } from './live.ts'
import { volumesView } from './storage.ts'
import type { History, HistoryRange, LiveSample, SpaceHistory } from './types.ts'

/**
 * Sentinel's own metric history: each minute's live samples averaged into one row and kept
 * for 7 days, then hourly averages and peaks, which are kept for good. Netdata has no per-thread or VPN-tunnel history, so Sentinel keeps its own.
 */

export const RANGE_SECONDS: Record<HistoryRange, number> = { '15m': 900, '1h': 3600, '6h': 21_600, '24h': 86_400, '7d': 604_800, '30d': 2_592_000, '90d': 7_776_000, '1y': 31_536_000, all: 0 }
const POINTS = 360

type Flat = Record<string, number | null>

export function flatten(s: LiveSample): Flat {
  const out: Flat = {}
  for (const [k, v] of Object.entries(s)) {
    if (k === 't') continue
    if (Array.isArray(v)) v.forEach((x, i) => (out[`${k}.${i}`] = x))
    else out[k] = v as number | null
  }
  return out
}

let minute = 0
let sums: Record<string, number> = {}
let counts: Record<string, number> = {}

function flush(): void {
  if (!minute) return
  const avg: Flat = {}
  for (const k of Object.keys(sums)) avg[k] = counts[k] ? sums[k] / counts[k] : null
  db.prepare('INSERT OR REPLACE INTO metric_minutes (ts, json) VALUES (?, ?)').run(minute, JSON.stringify(avg))
}

export function startHistory(): void {
  rollHours(Math.floor(Date.now() / 1000))
  onSample((s) => {
    const m = s.t - (s.t % 60)
    if (m !== minute) {
      flush()
      if (Math.floor(m / HOUR) !== Math.floor(minute / HOUR)) rollHours(m)
      minute = m
      sums = {}
      counts = {}
    }
    for (const [k, v] of Object.entries(flatten(s))) {
      if (v === null || !Number.isFinite(v)) continue
      sums[k] = (sums[k] ?? 0) + v
      counts[k] = (counts[k] ?? 0) + 1
    }
  })
}

export function minuteRows(fromSec: number, toSec: number): { ts: number; v: Flat }[] {
  return (db.prepare('SELECT ts, json FROM metric_minutes WHERE ts >= ? AND ts < ? ORDER BY ts').all(fromSec, toSec) as { ts: number; json: string }[]).map((r) => ({
    ts: r.ts,
    v: JSON.parse(r.json) as Flat,
  }))
}

// ---------- hours, kept for good ----------

interface Hour {
  ts: number
  /** How many minutes it holds, so that a part hour counts for less. */
  minutes: number
  avg: Flat
  peak: Flat
}

const HOUR = 3600
/** What matters about these is how low they went. */
const LOWEST = new Set(['memAvail', 'fanRpm'])
const worse = (k: string, a: number, b: number) => (LOWEST.has(k) ? Math.min(a, b) : Math.max(a, b))
/** Four digits are plenty for a chart, and keep a year at about 12 MB. */
const short = (v: number) => Number(v.toPrecision(4))

function toHours(rows: { ts: number; v: Flat }[]): Hour[] {
  const byHour = new Map<number, typeof rows>()
  for (const r of rows) {
    const ts = r.ts - (r.ts % HOUR)
    if (!byHour.has(ts)) byHour.set(ts, [])
    byHour.get(ts)!.push(r)
  }
  return [...byHour].map(([ts, minutes]) => {
    const avg: Flat = {}
    const peak: Flat = {}
    const count: Record<string, number> = {}
    for (const { v } of minutes) {
      for (const [k, x] of Object.entries(v)) {
        if (x === null) continue
        avg[k] = (avg[k] ?? 0) + x
        peak[k] = worse(k, peak[k] ?? x, x)
        count[k] = (count[k] ?? 0) + 1
      }
    }
    for (const k of Object.keys(avg)) {
      avg[k] = short(avg[k]! / count[k])
      peak[k] = short(peak[k]!)
    }
    return { ts, minutes: minutes.length, avg, peak }
  })
}

const nextHour = () => {
  const last = (db.prepare('SELECT MAX(ts) t FROM metric_hours').get() as { t: number | null }).t
  return last === null ? 0 : last + HOUR
}

/** Sums up every hour that ended by `before` and has not been yet, starting with the minutes from before hours were kept. */
export function rollHours(before: number): void {
  const insert = db.prepare('INSERT OR REPLACE INTO metric_hours (ts, minutes, json) VALUES (?, ?, ?)')
  for (const h of toHours(minuteRows(nextHour(), before - (before % HOUR)))) insert.run(h.ts, h.minutes, JSON.stringify([h.avg, h.peak]))
}

function hourRows(from: number, to: number): Hour[] {
  const rows = db.prepare('SELECT ts, minutes, json FROM metric_hours WHERE ts >= ? AND ts < ? ORDER BY ts').all(from, to) as { ts: number; minutes: number; json: string }[]
  const hours = rows.map(({ ts, minutes, json }) => {
    const [avg, peak] = JSON.parse(json) as [Flat, Flat]
    return { ts, minutes, avg, peak }
  })
  // The hour under way has only minutes so far.
  return [...hours, ...toHours(minuteRows(Math.max(from, nextHour()), to))]
}

export const historyFrom = () => (db.prepare('SELECT MIN(ts) t FROM metric_hours').get() as { t: number | null }).t

// ---------- charts ----------

const DAY = 86_400
/** Seconds per point for the ranges made of hours. */
const LONG: Partial<Record<HistoryRange, number>> = { '30d': 2 * HOUR, '90d': 6 * HOUR, '1y': DAY }

interface Axis {
  start: number
  bucket: number
  n: number
}

/** Points for `span` seconds up to now. Long ones begin at the Host's own midnight, give or take a clock change. */
function axis(span: number, bucket: number, nowSec: number): Axis {
  const shift = bucket < HOUR * 2 ? 0 : new Date(nowSec * 1000).getTimezoneOffset() * 60
  const n = Math.ceil(span / bucket)
  const end = nowSec - ((((nowSec - shift) % bucket) + bucket) % bucket)
  return { start: end - (n - 1) * bucket, bucket, n }
}

/** Everything since `from`, in whole days per point. */
function allAxis(from: number, nowSec: number): Axis {
  const days = Math.max(1, Math.ceil((nowSec - from) / DAY))
  const bucket = Math.ceil(days / POINTS) * DAY
  return axis(days * DAY + bucket, bucket, nowSec)
}

const times = (a: Axis) => Array.from({ length: a.n }, (_, i) => a.start + i * a.bucket)

/** History averaged into at most about 360 points. Buckets with no data are null, so gaps show. */
export function history(range: HistoryRange, nowSec = Math.floor(Date.now() / 1000)): History {
  const long = range === 'all' || range in LONG
  const span = RANGE_SECONDS[range]
  const a = range === 'all' ? allAxis(historyFrom() ?? nowSec, nowSec) : axis(span, LONG[range] ?? Math.max(60, Math.ceil(span / POINTS / 60) * 60), nowSec)
  const rows: Hour[] = long ? hourRows(a.start, nowSec) : minuteRows(a.start, nowSec).map((r) => ({ ts: r.ts, minutes: 1, avg: r.v, peak: {} }))
  const sum: Record<string, number[]> = {}
  const cnt: Record<string, number[]> = {}
  const peaks: Record<string, (number | null)[]> = {}
  for (const r of rows) {
    const i = Math.floor((r.ts - a.start) / a.bucket)
    if (i < 0 || i >= a.n) continue
    for (const [k, v] of Object.entries(r.avg)) {
      if (v === null) continue
      ;(sum[k] ??= new Array(a.n).fill(0))[i] += v * r.minutes
      ;(cnt[k] ??= new Array(a.n).fill(0))[i] += r.minutes
    }
    for (const [k, v] of Object.entries(r.peak)) {
      if (v === null) continue
      const p = (peaks[k] ??= new Array(a.n).fill(null))
      p[i] = worse(k, p[i] ?? v, v)
    }
  }
  const series: History['series'] = {}
  for (const k of Object.keys(sum)) series[k] = sum[k].map((s, i) => (cnt[k][i] ? short(s / cnt[k][i]) : null))
  for (const k of Object.keys(peaks)) peaks[k] = peaks[k].map((v) => (v === null ? null : short(v)))
  return { t: times(a), series, ...(long && { peaks }) }
}

/** Free space over time. It is sampled every 10 minutes, so a point is never shorter than 20. */
export function spaceHistory(range: HistoryRange, nowSec = Math.floor(Date.now() / 1000)): SpaceHistory {
  const shown = volumesView(nowSec * 1000).filter((v) => v.mount !== '/boot/efi')
  const first = (db.prepare('SELECT MIN(ts) t FROM volume_samples').get() as { t: number | null }).t
  const a = range === 'all' ? allAxis(first === null ? nowSec : Math.floor(first / 1000), nowSec) : range === '7d' ? axis(7 * DAY, 1800, nowSec) : axis(Math.max(DAY, RANGE_SECONDS[range]), LONG[range] ?? 1200, nowSec)
  return {
    t: times(a),
    spaces: shown.map((v) => {
      const free: (number | null)[] = new Array(a.n).fill(null)
      const rows = db.prepare('SELECT CAST((ts / 1000 - ?1) / ?2 AS INTEGER) i, AVG(free_bytes) free FROM volume_samples WHERE mount = ?3 AND ts >= ?1 * 1000 AND ts < ?4 * 1000 GROUP BY i').all(a.start, a.bucket, v.mount, nowSec) as { i: number; free: number }[]
      for (const r of rows) if (r.i < a.n) free[r.i] = short(r.free / 1e9)
      const limit = (pct: number, gb: number) => Math.max((pct / 100) * v.sizeGb, gb)
      return { mount: v.mount, name: v.name, free, sizeGb: v.sizeGb, warnGb: limit(v.warnPct, v.warnGb), critGb: limit(v.critPct, v.critGb) }
    }),
  }
}

/** Highest one-minute average of each key over a period, for Reports. */
export function peaks(fromMs: number, toMs: number, keys: string[]): Record<string, { value: number; at: number } | null> {
  const out: Record<string, { value: number; at: number } | null> = Object.fromEntries(keys.map((k) => [k, null]))
  for (const r of minuteRows(Math.floor(fromMs / 1000), Math.floor(toMs / 1000))) {
    for (const k of keys) {
      const v = r.v[k]
      if (v !== null && v !== undefined && (!out[k] || v > out[k]!.value)) out[k] = { value: v, at: r.ts * 1000 }
    }
  }
  return out
}
