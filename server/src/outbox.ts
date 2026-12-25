// Alert messages waiting for Discord. They are kept in the database until Discord accepts them, so an
// Alert raised while Discord is unreachable, or just before a restart, still arrives (docs/spec.md §9).
import { getAlert, type AlertEvent, type AlertRow } from './alerts.ts'
import { db } from './db.ts'
import { maintenance, URGENT } from './maintenance.ts'
import { errMsg, log } from './util.ts'

export interface Delivery {
  id: number
  type: AlertEvent['type']
  /** The Alert as it is now, which may have moved on since the message was queued. */
  alert: AlertRow
  mention: boolean
  queuedAt: number
}

/** `refused` means Discord will never accept this message. Anything that might work later is `retry`. */
export type DeliveryResult = 'ok' | 'refused' | 'retry'
export type Deliver = (d: Delivery) => Promise<DeliveryResult>

interface Row {
  id: number
  alert_id: number
  type: AlertEvent['type']
  mention: number
  queued_at: number
}

export function enqueue(e: AlertEvent, now = Date.now()): void {
  // A reminder adds nothing while an earlier message about the same Alert is still waiting.
  if (e.type === 'reminder' && db.prepare("SELECT 1 FROM alert_outbox WHERE alert_id = ? AND type IN ('fired', 'escalated', 'reminder')").get(e.alert.id)) return
  db.prepare('INSERT INTO alert_outbox (alert_id, type, mention, queued_at) VALUES (?, ?, ?, ?)').run(e.alert.id, e.type, 'mention' in e && e.mention ? 1 : 0, now)
}

/** Leaves out what is held for Maintenance. An acknowledgement only edits a message, so it is not held. */
const SENDABLE = `FROM alert_outbox o LEFT JOIN alerts a ON a.id = o.alert_id
  WHERE (? = 0 OR a.id IS NULL OR o.type = 'acked' OR a.rule IN (${URGENT.map(() => '?').join(', ')}))`
const args = () => [maintenance() ? 1 : 0, ...URGENT]

export function oldestQueued(): number | null {
  return (db.prepare(`SELECT MIN(o.queued_at) t ${SENDABLE}`).get(...args()) as { t: number | null }).t
}

const next = () => db.prepare(`SELECT o.* ${SENDABLE} ORDER BY o.id LIMIT 1`).get(...args()) as unknown as Row | undefined
const remove = (id: number) => db.prepare('DELETE FROM alert_outbox WHERE id = ?').run(id)

/** Why messages are waiting, so that each reason is logged once. */
let waiting = ''

async function drain(deliver: Deliver): Promise<void> {
  for (let row = next(); row; row = next()) {
    const alert = getAlert(row.alert_id)
    const over = !alert || alert.resolved_at !== null
    if (!alert || (over && (row.type === 'escalated' || row.type === 'reminder')) || (row.type === 'reminder' && alert.acked_at)) {
      remove(row.id)
      continue
    }
    let result: DeliveryResult
    let why = 'not connected'
    try {
      result = await deliver({ id: row.id, type: row.type, alert, mention: !!row.mention && !over && !alert.acked_at, queuedAt: row.queued_at })
    } catch (e) {
      result = 'retry'
      why = errMsg(e)
    }
    if (result === 'retry') {
      if (why !== waiting) log.warn('Alert messages are waiting for Discord:', why)
      waiting = why
      return
    }
    if (waiting) log.info('Alert messages are being delivered again')
    waiting = ''
    // A late first message already says the Alert is over, so nothing else about it is needed.
    if (row.type === 'fired' && over) db.prepare('DELETE FROM alert_outbox WHERE alert_id = ?').run(row.alert_id)
    else remove(row.id)
  }
}

let draining: Promise<void> | null = null
let again = false

/** Sends what is waiting, oldest first, and stops at the first message that has to wait. */
export function flush(deliver: Deliver): Promise<void> {
  if (draining) {
    again = true
    return draining
  }
  draining = (async () => {
    try {
      do {
        again = false
        await drain(deliver)
      } while (again)
    } finally {
      // Cleared in the same step as the last look at `again`, so no request falls in between.
      draining = null
    }
  })()
  return draining
}
