import { db } from './db.ts'
import { onSample } from './live.ts'
import type { History, HistoryRange, LiveSample } from './types.ts'

/**
 * Sentinel's own metric history: each minute's live samples averaged into one row and kept
 * for 7 days. Netdata has no per-thread or VPN-tunnel history, so Sentinel keeps its own.
 */

export const RANGE_SECONDS: Record<HistoryRange, number> = { '15m': 900, '1h': 3600, '6h': 21_600, '24h': 86_400, '7d': 604_800 }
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
  onSample((s) => {
    const m = s.t - (s.t % 60)
    if (m !== minute) {
      flush()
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

/** History averaged into at most 360 points. Buckets with no data are null, so gaps show. */
export function history(range: HistoryRange, nowSec = Math.floor(Date.now() / 1000)): History {
  const span = RANGE_SECONDS[range]
  const bucket = Math.max(60, Math.ceil(span / POINTS / 60) * 60)
  const from = nowSec - span
  const rows = minuteRows(from - (from % bucket), nowSec)
  const n = Math.ceil(span / bucket)
  const start = nowSec - (nowSec % bucket) - (n - 1) * bucket
  const t = Array.from({ length: n }, (_, i) => start + i * bucket)
  const sum: Record<string, number[]> = {}
  const cnt: Record<string, number[]> = {}
  for (const r of rows) {
    const i = Math.floor((r.ts - start) / bucket)
    if (i < 0 || i >= n) continue
    for (const [k, v] of Object.entries(r.v)) {
      if (v === null) continue
      ;(sum[k] ??= new Array(n).fill(0))[i] += v
      ;(cnt[k] ??= new Array(n).fill(0))[i]++
    }
  }
  const series: History['series'] = {}
  for (const k of Object.keys(sum)) series[k] = sum[k].map((s, i) => (cnt[k][i] ? s / cnt[k][i] : null))
  return { t, series }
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
