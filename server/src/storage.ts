import fs from 'node:fs'
import { getSettings, kvGet, kvSet, recordVolume, volumeSamples } from './db.ts'
import { latest } from './live.ts'
import { chartHistory, dim } from './netdata.ts'
import type { Smart, Volume } from './types.ts'

export const VOLUMES = ['/', '/boot/efi']
const GIB = 1024 ** 3

function deviceOf(mount: string): string {
  const line = fs
    .readFileSync('/proc/mounts', 'utf8')
    .split('\n')
    .find((l) => l.split(' ')[1] === mount)
  return line?.split(' ')[0].replace('/dev/', '') ?? '?'
}

function space(mount: string): { free: number; used: number; total: number } | null {
  const chart = `disk_space.${mount}`
  const avail = dim(latest, chart, 'avail')
  const used = dim(latest, chart, 'used')
  const reserved = dim(latest, chart, 'reserved_for_root') ?? 0
  if (avail === null || used === null) return null
  return { free: avail * GIB, used: used * GIB, total: (avail + used + reserved) * GIB }
}

/**
 * Days until full by least-squares fit of free space over the last 7 days. Null when
 * there is under a day of data or the Volume is not filling.
 */
export function fillForecast(samples: { ts: number; free: number }[]): number | null {
  if (samples.length < 3 || samples.at(-1)!.ts - samples[0].ts < 86_400_000) return null
  const n = samples.length
  const mx = samples.reduce((a, s) => a + s.ts, 0) / n
  const my = samples.reduce((a, s) => a + s.free, 0) / n
  let num = 0
  let den = 0
  for (const s of samples) {
    num += (s.ts - mx) * (s.free - my)
    den += (s.ts - mx) ** 2
  }
  const slope = num / den
  if (!(slope < 0)) return null
  const days = samples.at(-1)!.free / -slope / 86_400_000
  return days > 3650 ? null : days
}

export function sampleVolumes(now = Date.now()): void {
  for (const m of VOLUMES) {
    const s = space(m)
    if (s) recordVolume(m, now, Math.round(s.free), Math.round(s.total))
  }
}

export function volumesView(now = Date.now()): Volume[] {
  const settings = getSettings()
  const out: Volume[] = []
  for (const m of VOLUMES) {
    const s = space(m)
    if (!s) continue
    const v = settings.volumes[m]
    out.push({
      mount: m,
      device: deviceOf(m),
      sizeGb: s.total / 1e9,
      usedGb: s.used / 1e9,
      freeGb: s.free / 1e9,
      warnPct: v?.warnPct ?? 15,
      critPct: v?.critPct ?? 5,
      warnGb: v?.warnGb ?? 0,
      critGb: v?.critGb ?? 0,
      fullInDays: fillForecast(volumeSamples(m, now - 7 * 86_400_000)),
    })
  }
  return out
}

// ---------- drive health, from Netdata's NVMe collector (smartctl needs root) ----------

/** Media errors don't heal, so they are added up rather than forgotten once Netdata's rate is back to 0. */
interface MediaErrors {
  total: number
  lastAt: number | null
  checkedAt: number
}
const NO_ERRORS: MediaErrors = { total: 0, lastAt: null, checkedAt: 0 }
const mediaErrors = (): MediaErrors => kvGet<MediaErrors>('smart.mediaErrors') ?? NO_ERRORS
const DAY = 86_400_000

/** Adds a period's error rate (per second) to the count. */
export function addMediaErrors(m: MediaErrors, perSecond: number, seconds: number, now: number): MediaErrors {
  const n = Math.round(perSecond * seconds)
  return { total: m.total + n, lastAt: n ? now : m.lastAt, checkedAt: now }
}

/** The Alert stays for 30 days after the last new error. */
export function recentMediaErrors(now = Date.now()): boolean {
  const at = mediaErrors().lastAt
  return at !== null && now - at < 30 * DAY
}

/** Returns whether the drive has had new media errors since the last look. */
export async function refreshSmart(now = Date.now()): Promise<boolean> {
  const m = mediaErrors()
  // Since the last look, so nothing is counted twice or missed; an hour the first time, a day at most.
  const seconds = Math.round(Math.min(m.checkedAt ? now - m.checkedAt : 3_600_000, DAY) / 1000)
  // Netdata updates this chart slowly. Too short a period would often hold no reading at all.
  if (seconds < 600) return false
  try {
    const h = await chartHistory('nvme.device_nvme0_media_errors_rate', seconds, 1)
    const next = addMediaErrors(m, Object.values(h.cols)[0]?.[0] ?? 0, seconds, now)
    kvSet('smart.mediaErrors', next)
    return next.total > m.total
  } catch {
    return false
  }
}

export function smartView(): Smart & { criticalWarnings: string[] } {
  const c = latest['nvme.device_nvme0_critical_warnings_state']
  const warnings = c ? Object.entries(c.dimensions).filter(([, d]) => (d.value ?? 0) > 0).map(([k]) => k.replaceAll('_', ' ')) : []
  let model = 'NVMe drive'
  try {
    model = fs.readFileSync('/sys/class/nvme/nvme0/model', 'utf8').trim()
  } catch {}
  const errors = mediaErrors()
  const poh = dim(latest, 'nvme.device_nvme0_power_on_time', 'power-on')
  return {
    model,
    health: !c ? 'Unknown' : warnings.length ? `Warning: ${warnings.join(', ')}` : 'Passed',
    wearPct: dim(latest, 'nvme.device_nvme0_estimated_endurance_perc', 'used'),
    sparePct: dim(latest, 'nvme.device_nvme0_available_spare_perc', 'spare'),
    mediaErrors: errors.total,
    lastMediaErrorAt: errors.lastAt,
    powerOnHours: poh === null ? null : Math.round(poh / 3600),
    unsafeShutdowns: dim(latest, 'nvme.device_nvme0_unsafe_shutdowns_count', 'unsafe'),
    criticalWarnings: warnings,
  }
}
