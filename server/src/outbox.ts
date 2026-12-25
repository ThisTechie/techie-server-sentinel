// Alert messages waiting for Discord, and for the Operator's phones. They are kept in the database until
// they have been accepted, so an Alert raised while the other side is unreachable, or just before a
// restart, still arrives (docs/spec.md §9, §19). Each has a queue of its own, so neither holds up the other.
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

/** `refused` means this message will never be accepted. Anything that might work later is `retry`. */
export type DeliveryResult = 'ok' | 'refused' | 'retry'
export type Deliver = (d: Delivery) => Promise<DeliveryResult>

interface Row {
  id: number
  alert_id: number
  type: AlertEvent['type']
  mention: number
  queued_at: number
}

export interface Outbox {
  enqueue(e: AlertEvent, now?: number): void
  /** When the oldest message that may be sent now was queued. */
  oldestQueued(): number | null
  /** Sends what is waiting, oldest first, and stops at the first message that has to wait. */
  flush(deliver: Deliver): Promise<void>
}

function outbox(table: 'alert_outbox' | 'phone_outbox', to: string): Outbox {
  /** Leaves out what is held for Maintenance. An acknowledgement only edits a message, so it is not held. */
  const SENDABLE = `FROM ${table} o LEFT JOIN alerts a ON a.id = o.alert_id
  WHERE (? = 0 OR a.id IS NULL OR o.type = 'acked' OR a.rule IN (${URGENT.map(() => '?').join(', ')}))`
  const args = () => [maintenance() ? 1 : 0, ...URGENT]

  const next = () => db.prepare(`SELECT o.* ${SENDABLE} ORDER BY o.id LIMIT 1`).get(...args()) as unknown as Row | undefined
  const remove = (id: number) => db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id)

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
        if (why !== waiting) log.warn(`Alert messages are waiting for ${to}:`, why)
        waiting = why
        return
      }
      if (waiting) log.info(`Alert messages are being delivered to ${to} again`)
      waiting = ''
      // A late first message already says the Alert is over, so nothing else about it is needed.
      if (row.type === 'fired' && over) db.prepare(`DELETE FROM ${table} WHERE alert_id = ?`).run(row.alert_id)
      else remove(row.id)
    }
  }

  let draining: Promise<void> | null = null
  let again = false

  return {
    enqueue(e, now = Date.now()) {
      // A reminder adds nothing while an earlier message about the same Alert is still waiting.
      if (e.type === 'reminder' && db.prepare(`SELECT 1 FROM ${table} WHERE alert_id = ? AND type IN ('fired', 'escalated', 'reminder')`).get(e.alert.id)) return
      db.prepare(`INSERT INTO ${table} (alert_id, type, mention, queued_at) VALUES (?, ?, ?, ?)`).run(e.alert.id, e.type, 'mention' in e && e.mention ? 1 : 0, now)
    },
    oldestQueued: () => (db.prepare(`SELECT MIN(o.queued_at) t ${SENDABLE}`).get(...args()) as { t: number | null }).t,
    flush(deliver) {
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
    },
  }
}

export const { enqueue, oldestQueued, flush } = outbox('alert_outbox', 'Discord')
export const phoneOutbox = outbox('phone_outbox', 'the phone')
