import os from 'node:os'
import { backupHits } from './backup.ts'
import { RULES } from './config.ts'
import { db, getSettings } from './db.ts'
import { exposureState } from './exposure.ts'
import { justPaired } from './remotePhones.ts'
import { latest, netdataOk, ring } from './live.ts'
import { isHeld } from './maintenance.ts'
import { mediaHits } from './media.ts'
import { dim } from './netdata.ts'
import { blockedBy, shownServices, state as serviceState, vpn } from './services.ts'
import { fmtSize, recentMediaErrors, smartView, spaceNow } from './storage.ts'
import type { Alert, RuleSetting, Severity, Snooze } from './types.ts'
import { confirmSecurity, oldestSecuritySince, rebootRequiredSince, updatesView } from './updates.ts'
import { fmtDuration, log } from './util.ts'

/** A rule's condition holding for one subject right now. */
interface Hit {
  subjectKey: string
  subject: string
  value: string
  severity?: Severity
  /** Its condition cannot be judged now: an open Alert stays as it is, and no new one is raised. */
  unknown?: true
}

export interface AlertRow {
  id: number
  rule: string
  subject_key: string
  severity: Severity
  subject: string
  value: string
  started_at: number
  resolved_at: number | null
  acked_at: number | null
  discord_message_id: string | null
  last_notified_at: number | null
}

export type AlertEvent =
  | { type: 'fired' | 'escalated' | 'reminder'; alert: AlertRow; mention: boolean }
  | { type: 'resolved'; alert: AlertRow }
  | { type: 'acked'; alert: AlertRow }

const listeners = new Set<(e: AlertEvent) => void>()
export function onAlertEvent(f: (e: AlertEvent) => void): void {
  listeners.add(f)
}
function emit(e: AlertEvent): void {
  for (const f of listeners) {
    try {
      f(e)
    } catch (err) {
      log.error('alert listener failed:', err)
    }
  }
}

const RANK: Record<Severity, number> = { Info: 0, Warning: 1, Critical: 2 }
const ruleName = (id: string) => RULES.find((r) => r.id === id)?.name ?? id
const deg = (v: number) => `${Math.round(v)} °C`

// ---------- conditions: each returns its current Hits, or null when the data is unavailable ----------

type Evaluator = (rule: RuleSetting) => Hit[] | null

function temp(value: number | null | undefined, subject: string): Evaluator {
  return (r) => (value === null || value === undefined ? null : value > (r.threshold ?? Infinity) ? [{ subjectKey: subject, subject, value: deg(value) }] : [])
}

function evaluators(now: number): Record<string, Evaluator> {
  const s = ring.at(-1)
  const fresh = s && netdataOk() ? s : undefined
  const settings = getSettings()
  const swapTotal = (dim(latest, 'mem.swap', 'free') ?? 0) + (dim(latest, 'mem.swap', 'used') ?? 0)
  return {
    cpu_temp: temp(fresh?.tPkg, 'CPU package'),
    cpu_temp_severe: temp(fresh?.tPkg, 'CPU package'),
    nvme_temp: temp(fresh?.tNvme, 'NVMe drive'),
    ambient_temp: temp(fresh?.tAmbient, 'Chassis ambient'),
    fan_stopped: (r) => {
      if (!fresh || fresh.fanRpm === null || fresh.tPkg === null) return null
      return fresh.fanRpm === 0 && fresh.tPkg > (r.threshold ?? 60) ? [{ subjectKey: 'fan', subject: 'CPU fan', value: `0 rpm at ${deg(fresh.tPkg)}` }] : []
    },
    cpu_usage: (r) => (!fresh ? null : fresh.cpu > (r.threshold ?? 100) ? [{ subjectKey: 'cpu', subject: 'CPU', value: `${Math.round(fresh.cpu)}%` }] : []),
    mem_available: (r) => {
      if (!fresh) return null
      const pct = (fresh.memAvail * 1024 ** 3 * 100) / os.totalmem()
      return pct < (r.threshold ?? 0) ? [{ subjectKey: 'mem', subject: 'Memory', value: `${pct.toFixed(1)}% available` }] : []
    },
    swap_used: (r) => {
      if (!fresh || swapTotal <= 0) return fresh ? [] : null
      const pct = (fresh.swap * 1024 * 100) / swapTotal
      return pct > (r.threshold ?? 100) ? [{ subjectKey: 'swap', subject: 'Swap', value: `${Math.round(pct)}% used` }] : []
    },
    service_down: (r) =>
      shownServices().flatMap((d) => {
        const st = serviceState.get(d.id)
        const cfg = settings.services[d.id]
        if (!st || cfg?.alerts === 'none' || !st.downStreak) return []
        if (cfg?.alertAfterMinutes ? st.downMs < cfg.alertAfterMinutes * 60_000 : st.downStreak < (r.threshold ?? 3)) return []
        return [{ subjectKey: d.id, subject: d.name, value: st.detail, severity: cfg?.critical ? 'Critical' : undefined }]
      }),
    service_degraded: () =>
      shownServices().flatMap((d) => {
        const st = serviceState.get(d.id)
        // The Unapproved Public Exposure rule alerts on Funnel itself.
        if (!st || d.id === 'funnel' || settings.services[d.id]?.alerts !== 'all' || st.status !== 'degraded') return []
        return [{ subjectKey: d.id, subject: d.name, value: st.detail }]
      }),
    service_unknown: () =>
      shownServices().flatMap((d) => {
        const st = serviceState.get(d.id)
        if (st?.status !== 'unknown' || d.configured === false || settings.services[d.id]?.alerts !== 'all') return []
        if (blockedBy(d)) return []
        return [{ subjectKey: d.id, subject: d.name, value: st.detail }]
      }),
    vpn_leak: () => (!vpn.checkedAt || vpn.error ? null : vpn.leak ? [{ subjectKey: 'gluetun', subject: 'gluetun', value: 'Exit IP matches the home IP' }] : []),
    volume_space: () =>
      spaceNow(now).flatMap(({ mount, volume: v }): Hit[] => {
        const cfg = settings.volumes[mount]
        if (!cfg) return []
        if (!v) return [{ subjectKey: mount, subject: mount, value: '', unknown: true }]
        const pct = (100 * v.freeGb) / v.sizeGb
        const value = `${fmtSize(v.freeGb)} free (${pct.toFixed(1)}%)`
        if (pct < cfg.critPct || v.freeGb < cfg.critGb) return [{ subjectKey: mount, subject: v.name, value, severity: 'Critical' }]
        if (pct < cfg.warnPct || v.freeGb < cfg.warnGb) return [{ subjectKey: mount, subject: v.name, value, severity: 'Warning' }]
        return []
      }),
    fill_forecast: () =>
      spaceNow(now).flatMap(({ mount, volume: v }): Hit[] => {
        const cfg = settings.volumes[mount]
        if (!cfg?.forecast) return []
        if (!v) return [{ subjectKey: mount, subject: mount, value: '', unknown: true }]
        if (v.fullInDays === null || v.fullInDays >= cfg.forecastDays) return []
        return [{ subjectKey: mount, subject: v.name, value: `Full in ${v.fullInDays < 1 ? `${Math.round(v.fullInDays * 24)} h` : `${v.fullInDays.toFixed(1)} days`}` }]
      }),
    drive_health: () => {
      const sm = smartView()
      if (sm.health === 'Unknown') return null
      const why = [...sm.criticalWarnings, ...(recentMediaErrors() ? [`${sm.mediaErrors} media error${sm.mediaErrors === 1 ? '' : 's'}, the last ${fmtDuration(Date.now() - sm.lastMediaErrorAt!)} ago`] : [])]
      return why.length ? [{ subjectKey: 'nvme0', subject: sm.model, value: why.join(', ') }] : []
    },
    backup: () => backupHits(),
    security_updates: (r) => {
      const since = oldestSecuritySince()
      if (since === null || Date.now() - since < (r.threshold ?? 24) * 3_600_000) return []
      // unattended-upgrades often installs them just before this fires, so look again first.
      if (!confirmSecurity()) return null
      const n = updatesView().updates.filter((u) => u.security).length
      return [{ subjectKey: 'security', subject: 'Security Updates', value: `${n} pending for ${fmtDuration(Date.now() - since)}` }]
    },
    reboot_required: (r) => {
      const since = rebootRequiredSince()
      if (since === null || Date.now() - since < (r.threshold ?? 3) * 86_400_000) return []
      return [{ subjectKey: 'host', subject: 'Host', value: `Reboot Required for ${fmtDuration(Date.now() - since)}` }]
    },
    firmware_update: () =>
      updatesView()
        .updates.filter((u) => u.source === 'firmware')
        .map((u) => ({ subjectKey: u.name, subject: u.name, value: `${u.from} → ${u.to}` })),
    public_exposure: () => {
      const ex = exposureState()
      if (!ex.checkedAt || ex.error) return null
      return ex.exposures.filter((e) => !e.approved).map((e) => ({ subjectKey: e.address, subject: `:${e.address}`, value: `Publishes ${e.serves}` }))
    },
    phone_paired: () => justPaired(now).map((p) => ({ subjectKey: `${p.id} ${p.added_at}`, subject: p.name, value: "Can now be used without Tailscale. If this wasn't you, remove it in Settings, Phones" })),
    netdata_down: () => (ring.length === 0 && process.uptime() < 60 ? null : netdataOk() ? [] : [{ subjectKey: 'netdata', subject: 'Netdata', value: 'No metrics' }]),
    ...Object.fromEntries(RULES.filter((r) => r.id.startsWith('request_')).map((r) => [r.id, () => mediaHits(r.id)])),
  }
}

// ---------- engine ----------

const pendingSince = new Map<string, number>()
const kOf = (rule: string, subjectKey: string) => `${rule}\u0000${subjectKey}`

export function openAlerts(): AlertRow[] {
  return db.prepare('SELECT * FROM alerts WHERE resolved_at IS NULL ORDER BY started_at DESC').all() as unknown as AlertRow[]
}

export function getAlert(id: number): AlertRow | null {
  return (db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as unknown as AlertRow | undefined) ?? null
}

export function setDiscordMessage(id: number, messageId: string): void {
  db.prepare('UPDATE alerts SET discord_message_id = ? WHERE id = ?').run(messageId, id)
}

function mentionFor(rule: RuleSetting, severity: Severity): boolean {
  if (rule.mention === 'always') return true
  if (rule.mention === 'never') return false
  return getSettings().mentionPolicy[severity]
}

/** Whether new Alerts are held back for this subject, by a snooze of its own or of the whole rule. */
export function isSnoozed(rule: string, subjectKey: string, now = Date.now()): boolean {
  return !!db.prepare("SELECT 1 FROM subject_snoozes WHERE rule = ? AND subject_key IN ('', ?) AND until > ?").get(rule, subjectKey, now)
}

export function evaluate(now = Date.now()): void {
  const settings = getSettings()
  const evs = evaluators(now)
  const open = openAlerts()
  for (const rule of settings.rules) {
    const ev = evs[rule.id]
    if (!ev) continue
    let hits: Hit[] | null
    try {
      hits = rule.enabled ? ev(rule) : []
    } catch (e) {
      log.warn(`rule ${rule.id} failed:`, e)
      continue
    }
    if (hits === null) continue
    const unknown = new Set(hits.filter((h) => h.unknown).map((h) => h.subjectKey))
    hits = hits.filter((h) => !h.unknown)
    const hitKeys = new Set(hits.map((h) => h.subjectKey))

    for (const a of open.filter((a) => a.rule === rule.id && !hitKeys.has(a.subject_key) && !unknown.has(a.subject_key))) {
      db.prepare('UPDATE alerts SET resolved_at = ? WHERE id = ?').run(now, a.id)
      log.info(`Resolved: ${ruleName(a.rule)} – ${a.subject}`)
      emit({ type: 'resolved', alert: { ...a, resolved_at: now } })
    }
    for (const k of [...pendingSince.keys()]) if (k.startsWith(`${rule.id}\u0000`) && !hitKeys.has(k.split('\u0000')[1])) pendingSince.delete(k)

    for (const h of hits) {
      const severity = h.severity ?? rule.severity
      const existing = open.find((a) => a.rule === rule.id && a.subject_key === h.subjectKey)
      if (existing) {
        if (existing.value !== h.value || existing.severity !== severity) {
          db.prepare('UPDATE alerts SET value = ?, severity = ? WHERE id = ?').run(h.value, severity, existing.id)
          if (RANK[severity] > RANK[existing.severity]) {
            const updated = { ...existing, value: h.value, severity, acked_at: null }
            db.prepare('UPDATE alerts SET acked_at = NULL, last_notified_at = ? WHERE id = ?').run(now, existing.id)
            emit({ type: 'escalated', alert: updated, mention: mentionFor(rule, severity) })
          }
        }
        continue
      }
      const key = kOf(rule.id, h.subjectKey)
      const since = pendingSince.get(key) ?? now
      pendingSince.set(key, since)
      if (now - since < rule.holdSeconds * 1000) continue
      if (isSnoozed(rule.id, h.subjectKey, now)) continue
      pendingSince.delete(key)
      const r = db
        .prepare('INSERT INTO alerts (rule, subject_key, severity, subject, value, started_at, last_notified_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(rule.id, h.subjectKey, severity, h.subject, h.value, since, now)
      const row = getAlert(Number(r.lastInsertRowid))!
      log.info(`Firing (${severity}): ${ruleName(rule.id)} – ${h.subject}: ${h.value}`)
      emit({ type: 'fired', alert: row, mention: mentionFor(rule, severity) })
    }
  }
  remind(now)
}

function remind(now: number): void {
  const minutes = getSettings().reminderMinutes
  if (!minutes) return
  for (const a of openAlerts()) {
    if (a.severity !== 'Critical' || a.acked_at || isHeld(a.rule) || isSnoozed(a.rule, a.subject_key, now)) continue
    if (now - (a.last_notified_at ?? a.started_at) < minutes * 60_000) continue
    db.prepare('UPDATE alerts SET last_notified_at = ? WHERE id = ?').run(now, a.id)
    const rule = getSettings().rules.find((r) => r.id === a.rule)
    emit({ type: 'reminder', alert: a, mention: rule ? mentionFor(rule, a.severity) : true })
  }
}

// ---------- Operator actions ----------

export function acknowledge(id: number): AlertRow | null {
  const a = getAlert(id)
  if (!a || a.resolved_at || a.acked_at) return a
  db.prepare('UPDATE alerts SET acked_at = ? WHERE id = ?').run(Date.now(), id)
  const row = getAlert(id)!
  emit({ type: 'acked', alert: row })
  return row
}

/** Snoozes one subject of a rule, such as one service, or the whole rule when none is given. */
export function snooze(rule: string, until: number, subject?: { key: string; name: string }): void {
  if (!RULES.some((r) => r.id === rule)) throw new Error(`Unknown rule ${rule}`)
  db.prepare('INSERT INTO subject_snoozes (rule, subject_key, subject, until) VALUES (?, ?, ?, ?) ON CONFLICT(rule, subject_key) DO UPDATE SET until = excluded.until, subject = excluded.subject').run(
    rule,
    subject?.key ?? '',
    subject?.name ?? '',
    until,
  )
}

/** Snoozes only what this Alert is about. */
export function snoozeAlert(id: number, until: number): AlertRow | null {
  const a = getAlert(id)
  if (a) snooze(a.rule, until, { key: a.subject_key, name: a.subject })
  return a
}

export function unsnooze(rule: string, subjectKey = ''): void {
  db.prepare('DELETE FROM subject_snoozes WHERE rule = ? AND subject_key = ?').run(rule, subjectKey)
}

/** Makes an open Alert speak up again although it was acknowledged, because it got worse. */
export function remindAgain(rule: string): void {
  db.prepare('UPDATE alerts SET acked_at = NULL, last_notified_at = 0 WHERE rule = ? AND resolved_at IS NULL').run(rule)
}

// ---------- views ----------

export function toAlert(a: AlertRow): Alert {
  return {
    id: a.id,
    rule: a.rule,
    ruleName: ruleName(a.rule),
    severity: a.severity,
    subject: a.subject,
    subjectKey: a.subject_key,
    value: a.value,
    startedAt: a.started_at,
    resolvedAt: a.resolved_at,
    acknowledged: !!a.acked_at,
  }
}

/** Firing Alerts plus those resolved in the last 7 days. */
export function alertsView(now = Date.now()): Alert[] {
  const rows = db
    .prepare('SELECT * FROM alerts WHERE resolved_at IS NULL OR resolved_at > ? ORDER BY resolved_at IS NOT NULL, resolved_at DESC, started_at DESC, id DESC LIMIT 300')
    .all(now - 7 * 86_400_000) as unknown as AlertRow[]
  return rows.map(toAlert)
}

/** Up to 50 Resolved Alerts that ended before this one, latest first. */
export function olderAlerts(resolvedAt: number, id: number): { alerts: Alert[]; more: boolean } {
  const rows = db
    .prepare('SELECT * FROM alerts WHERE resolved_at < ?1 OR (resolved_at = ?1 AND (started_at, id) < (SELECT started_at, id FROM alerts WHERE id = ?2)) ORDER BY resolved_at DESC, started_at DESC, id DESC LIMIT 51')
    .all(resolvedAt, id) as unknown as AlertRow[]
  return { alerts: rows.slice(0, 50).map(toAlert), more: rows.length > 50 }
}

export function alertsBetween(from: number, to: number): AlertRow[] {
  return db.prepare('SELECT * FROM alerts WHERE started_at >= ? AND started_at < ? ORDER BY started_at').all(from, to) as unknown as AlertRow[]
}

export function snoozesView(now = Date.now()): Snooze[] {
  const rows = db.prepare('SELECT * FROM subject_snoozes WHERE until > ? ORDER BY until').all(now) as { rule: string; subject_key: string; subject: string; until: number }[]
  return rows.map((r) => ({ rule: r.rule, ruleName: ruleName(r.rule), subject: r.subject_key ? { key: r.subject_key, name: r.subject } : null, until: r.until }))
}
