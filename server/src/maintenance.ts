// Maintenance: while the Operator works on the Host, Alert messages are held back, and one message says
// afterwards what happened (docs/spec.md §8). Alerts are still raised and recorded as usual.
import { RULES } from './config.ts'
import { db, kvGet, kvSet } from './db.ts'
import { fmtDuration, log } from './util.ts'

export interface Maintenance {
  startedAt: number
  until: number
}

/** These are never held: planned work does not explain them, and waiting makes them worse. */
export const URGENT = ['vpn_leak', 'public_exposure', 'phone_paired', 'drive_health']
export const MAX_MINUTES = 24 * 60

const KEY = 'maintenance'
const LAST = 'maintenance.last'
const SUMMARY = 'maintenance.summary'

let current = kvGet<Maintenance>(KEY)
const listeners = new Set<() => void>()
export function onMaintenance(f: () => void): void {
  listeners.add(f)
}
function changed(): void {
  for (const f of listeners) f()
}

/** It lasts until `tickMaintenance` has ended it, so that nothing is sent before the summary is ready. */
export const maintenance = () => current
export const isHeld = (rule: string) => !!current && !URGENT.includes(rule)

/** Starts Maintenance, or moves the end of the one under way. */
export function startMaintenance(minutes: number, now = Date.now()): Maintenance {
  if (!Number.isFinite(minutes) || minutes < 5 || minutes > MAX_MINUTES) throw new Error('Maintenance can last from 5 minutes to 24 hours')
  current = { startedAt: current?.startedAt ?? now, until: now + minutes * 60_000 }
  kvSet(KEY, current)
  log.info(`Maintenance until ${new Date(current.until).toISOString()}`)
  changed()
  return current
}

interface Queued {
  alert_id: number
  rule: string
  subject: string
  value: string
  severity: string
  resolved_at: number | null
  started_at: number
}

/** Ends Maintenance: Alerts that came and went are only summed up, and the rest are then sent as usual. */
export function endMaintenance(now = Date.now()): void {
  if (!current) return
  const m = current
  const held = (db.prepare("SELECT o.alert_id, a.* FROM alert_outbox o JOIN alerts a ON a.id = o.alert_id WHERE o.type = 'fired' ORDER BY o.id").all() as unknown as Queued[]).filter((q) => isHeld(q.rule))
  const over = held.filter((q) => q.resolved_at !== null)
  const name = (q: Queued) => `${RULES.find((r) => r.id === q.rule)?.name ?? q.rule} · ${q.subject}`
  const times = new Map<string, number>()
  for (const q of over) times.set(name(q), (times.get(name(q)) ?? 0) + 1)
  const list = (title: string, lines: string[]) => (lines.length ? ['', `**${title}**`, ...lines.slice(0, 15), ...(lines.length > 15 ? [`and ${lines.length - 15} more`] : [])] : [])
  const text = [
    `It lasted ${fmtDuration(now - m.startedAt)}.${held.length ? '' : ' No Alerts were held back.'}`,
    ...list('Still Firing', held.filter((q) => q.resolved_at === null).map((q) => `${q.severity} · ${name(q)}: ${q.value}`)),
    ...list('Came and went', [...times].map(([n, c]) => (c > 1 ? `${n} (${c} times)` : n))),
  ].join('\n')

  db.exec('BEGIN')
  try {
    for (const q of over) db.prepare('DELETE FROM alert_outbox WHERE alert_id = ?').run(q.alert_id)
    // Phones get no summary, so what came and went is left out there.
    const phone = (db.prepare("SELECT o.alert_id, a.rule FROM phone_outbox o JOIN alerts a ON a.id = o.alert_id WHERE o.type = 'fired' AND a.resolved_at IS NOT NULL").all() as { alert_id: number; rule: string }[]).filter((q) => isHeld(q.rule))
    for (const q of phone) db.prepare('DELETE FROM phone_outbox WHERE alert_id = ?').run(q.alert_id)
    // The first message is about to be sent, so the next reminder is a full interval away.
    db.prepare(`UPDATE alerts SET last_notified_at = ? WHERE resolved_at IS NULL AND rule NOT IN (${URGENT.map(() => '?').join(', ')})`).run(now, ...URGENT)
    kvSet(LAST, { startedAt: m.startedAt, until: now })
    kvSet(SUMMARY, { at: now, text })
    kvSet(KEY, null)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  current = null
  log.info('Maintenance ended')
  changed()
}

/** Ends Maintenance once its time is up. */
export function tickMaintenance(now = Date.now()): void {
  if (current && now >= current.until) endMaintenance(now)
}

/** Whether a message queued then was held for Maintenance, rather than because Discord was unreachable. */
export function wasHeld(rule: string, queuedAt: number): boolean {
  const last = kvGet<Maintenance>(LAST)
  return !!last && !URGENT.includes(rule) && queuedAt >= last.startedAt && queuedAt <= last.until
}

/** The message about the last Maintenance, until it has been sent. */
export const pendingSummary = () => kvGet<{ at: number; text: string }>(SUMMARY)
export const summarySent = () => kvSet(SUMMARY, null)
