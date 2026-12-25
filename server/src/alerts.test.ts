import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, test } from 'node:test'

process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-alerts-test-${process.pid}.sqlite3`)
const { db, getSettings, recordCheck, restoreCheck, saveSettings } = await import('./db.ts')
const { acknowledge, evaluate, alertsView, getAlert, olderAlerts, onAlertEvent, openAlerts, remindAgain, snooze, snoozeAlert, snoozesView, unsnooze } = await import('./alerts.ts')
const { SERVICES, state } = await import('./services.ts')
const { DEFAULT_SETTINGS } = await import('./config.ts')
const { enqueue, flush, oldestQueued } = await import('./outbox.ts')
type Delivery = import('./outbox.ts').Delivery
type Status = import('./types.ts').Status

const MIN = 60_000
const events: string[] = []
onAlertEvent((e) => {
  events.push(`${e.type} ${e.alert.rule} ${e.alert.subject_key}${'mention' in e && e.mention ? ' @' : ''}`)
  enqueue(e, clock)
})
let clock = 0
const take = () => events.splice(0)
const set = (id: string, status: Status, downStreak = status === 'down' ? 3 : 0, downMs = 0) => state.set(id, { status, detail: `is ${status}`, lastCheck: clock, downStreak, downMs, since: clock })
const at = (ms: number) => evaluate((clock += ms))

beforeEach(() => {
  clock = Date.now()
  db.exec('DELETE FROM alerts; DELETE FROM subject_snoozes; DELETE FROM check_results; DELETE FROM alert_outbox')
  saveSettings(structuredClone(DEFAULT_SETTINGS))
  for (const s of SERVICES) set(s.id, 'up')
  at(0)
  take()
})

// ---------- the engine ----------

test('a service must fail three checks before its Alert fires, and it resolves when the service is back', () => {
  set('sonarr', 'down', 2)
  at(5000)
  assert.deepEqual(take(), [])
  set('sonarr', 'down', 3)
  at(5000)
  at(5000)
  assert.deepEqual(take(), ['fired service_down sonarr'])
  set('sonarr', 'up')
  at(5000)
  assert.deepEqual(take(), ['resolved service_down sonarr'])
  assert.equal(openAlerts().length, 0)
})

test('a service with a time of its own alerts after that time, not after three checks', () => {
  set('downloader-library', 'down', 9, 9 * MIN)
  at(5000)
  assert.deepEqual(take(), [])
  set('downloader-library', 'down', 11, 10 * MIN)
  at(5000)
  assert.deepEqual(take(), ['fired service_down downloader-library'])
  // Not checked while the Synology is Down: the open Alert stays, and nothing new is raised.
  set('synology', 'down', 1)
  set('downloader-library', 'unknown', 11, 10 * MIN)
  at(5000)
  at(11 * MIN)
  assert.deepEqual(take(), [])

  const s = structuredClone(DEFAULT_SETTINGS)
  s.services['downloader-library'].alertAfterMinutes = null
  saveSettings(s)
  set('downloader-library', 'up')
  at(5000)
  set('downloader-library', 'down', 3, 2 * MIN)
  at(5000)
  assert.deepEqual(take(), ['resolved service_down downloader-library', 'fired service_down downloader-library'])
})

test('older Alerts follow on from the last 7 days, 50 at a time, without gaps or repeats', () => {
  const add = db.prepare("INSERT INTO alerts (rule, subject_key, severity, subject, value, started_at, resolved_at) VALUES ('cpu_usage', 'cpu', 'Info', 'CPU', ?, ?, ?)")
  const DAY = 1440 * MIN
  // Pairs that ended at the same moment, across the 7-day line.
  for (let i = 0; i < 120; i++) add.run(String(i), clock - 5 * DAY - i * MIN, clock - 6.99 * DAY - Math.floor(i / 2) * 60 * MIN)
  const seen = alertsView(clock)
  assert.ok(seen.length > 0 && seen.length < 10)
  let more = true
  let pages = 0
  while (more) {
    const last = seen.at(-1)!
    const page = olderAlerts(last.resolvedAt!, last.id)
    seen.push(...page.alerts)
    more = page.more
    pages++
  }
  assert.equal(pages, 3)
  assert.deepEqual(seen.map((a) => Number(a.value)), Array.from({ length: 120 }, (_, i) => i))
})

test('how long a service was Down survives a restart, without the time it was Unknown', () => {
  const t = clock - 60 * MIN
  const rows: Status[] = ['down', 'up', 'down', 'down', 'unknown', 'down', 'down']
  rows.forEach((s, i) => recordCheck('downloader-library', t + i * MIN, s, 'x'))
  const r = restoreCheck('downloader-library')!
  assert.equal(r.downStreak, 4)
  assert.equal(r.downMs, 2 * MIN)
})

test('a condition must last its whole hold time, and starts again after a break', () => {
  set('plex', 'degraded')
  at(0)
  at(9 * MIN)
  set('plex', 'up')
  at(5000)
  set('plex', 'degraded')
  at(5000)
  at(9 * MIN)
  assert.deepEqual(take(), [])
  at(MIN)
  assert.deepEqual(take(), ['fired service_degraded plex'])
})

test('Critical Alerts mention the Operator and remind until acknowledged', () => {
  set('gluetun', 'down')
  at(0)
  assert.deepEqual(take(), ['fired service_down gluetun @'])
  at(29 * MIN)
  assert.deepEqual(take(), [])
  at(MIN)
  assert.deepEqual(take(), ['reminder service_down gluetun @'])
  acknowledge(openAlerts()[0].id)
  at(60 * MIN)
  assert.deepEqual(take(), ['acked service_down gluetun'])
})

test('a rise in Severity escalates and needs acknowledging again', () => {
  set('sonarr', 'down')
  at(0)
  acknowledge(openAlerts()[0].id)
  take()
  const s = structuredClone(getSettings())
  s.services.sonarr.critical = true
  saveSettings(s)
  at(5000)
  assert.deepEqual(take(), ['escalated service_down sonarr @'])
  assert.equal(openAlerts()[0].acked_at, null)
})

test('a Snoozed rule fires nothing new until it ends', () => {
  snooze('service_down', clock + 60 * MIN)
  set('sonarr', 'down')
  at(0)
  assert.deepEqual(take(), [])
  unsnooze('service_down')
  at(5000)
  assert.deepEqual(take(), ['fired service_down sonarr'])
})

// ---------- after a restart ----------

test('a service that is still Down after a restart keeps its Alert', () => {
  for (const [i, s] of (['up', 'down', 'down', 'unknown', 'down', 'down'] as const).entries()) recordCheck('gluetun', clock + i * MIN, s, 'x')
  const r = restoreCheck('gluetun')!
  assert.equal(r.downStreak, 4)
  assert.equal(r.since, clock + 4 * MIN)
  set('gluetun', 'down')
  at(0)
  take()
  state.set('gluetun', { ...r, lastCheck: r.ts })
  at(20_000)
  assert.deepEqual(take(), [])
  assert.equal(openAlerts().length, 1)
})

test('the count of failed checks starts again after a good one', () => {
  for (const [i, s] of (['down', 'down', 'down', 'degraded', 'down'] as const).entries()) recordCheck('sonarr', clock + i * MIN, s, 'x')
  assert.equal(restoreCheck('sonarr')!.downStreak, 1)
  recordCheck('plex', clock, 'up', 'x')
  assert.equal(restoreCheck('plex')!.downStreak, 0)
  assert.equal(restoreCheck('radarr'), null)
})

// ---------- Unknown and Docker ----------

test('a service that cannot be checked for 10 minutes raises an Alert, unless it is not set up', () => {
  set('jellyfin', 'unknown')
  set('synology', 'unknown')
  set('thistechie', 'unknown')
  at(0)
  at(9 * MIN)
  assert.deepEqual(take(), [])
  at(MIN)
  assert.deepEqual(take(), ['fired service_unknown jellyfin'])
})

test('when Docker is Down there is one Critical Alert, not one per container', () => {
  for (const s of SERVICES) if (s.kind === 'container') set(s.id, 'unknown')
  set('docker', 'down')
  at(0)
  at(20 * MIN)
  assert.deepEqual(take(), ['fired service_down docker @'])
})

// ---------- delivery ----------

const seen: Delivery[] = []
const got = () => seen.splice(0).map((d) => `${d.type}${d.alert.resolved_at ? ' over' : ''}${d.mention ? ' @' : ''}`)
const ok = async (d: Delivery) => (seen.push(d), 'ok' as const)
const offline = async () => 'retry' as const
const broken = async () => {
  throw new Error('Connect Timeout Error')
}

test('an Alert raised while Discord is unreachable is delivered later, once', async () => {
  set('gluetun', 'down')
  at(0)
  await flush(offline)
  await flush(broken)
  assert.equal(oldestQueued(), clock)
  await flush(ok)
  await flush(ok)
  assert.deepEqual(got(), ['fired @'])
  assert.equal(oldestQueued(), null)
})

test('an Alert that ended before it could be sent arrives as one message, without a mention', async () => {
  set('gluetun', 'down')
  at(0)
  at(31 * MIN)
  set('gluetun', 'up')
  at(MIN)
  assert.equal(take().length, 3)
  await flush(ok)
  assert.deepEqual(got(), ['fired over'])
  assert.equal(oldestQueued(), null)
})

test('reminders do not pile up, and stale ones are dropped', async () => {
  set('gluetun', 'down')
  at(0)
  await flush(ok)
  for (let i = 0; i < 4; i++) at(30 * MIN)
  assert.equal((db.prepare('SELECT COUNT(*) n FROM alert_outbox').get() as { n: number }).n, 1)
  acknowledge(openAlerts()[0].id)
  got()
  await flush(ok)
  assert.deepEqual(got(), ['acked'])
})

test('messages keep their order, and a refused one does not block the rest', async () => {
  set('sonarr', 'down')
  at(0)
  set('radarr', 'down')
  at(0)
  const order: string[] = []
  await flush(async (d) => {
    order.push(getAlert(d.alert.id)!.subject_key)
    return order.length === 1 ? 'refused' : 'ok'
  })
  assert.deepEqual(order, ['sonarr', 'radarr'])
  assert.equal(oldestQueued(), null)
})

// ---------- snoozing one subject ----------

test('snoozing an Alert covers only its own service', () => {
  set('sonarr', 'down')
  at(0)
  const a = openAlerts()[0]
  snoozeAlert(a.id, clock + 60 * MIN)
  assert.deepEqual(snoozesView(clock).map((s) => [s.rule, s.subject?.name]), [['service_down', 'sonarr']])
  set('sonarr', 'up')
  at(5000)
  take()
  set('sonarr', 'down')
  set('radarr', 'down')
  at(5000)
  assert.deepEqual(take(), ['fired service_down radarr'])
  unsnooze('service_down', 'sonarr')
  at(5000)
  assert.deepEqual(take(), ['fired service_down sonarr'])
})

test('a snoozed subject sends no reminders, but others do', () => {
  set('gluetun', 'down')
  set('docker', 'down')
  at(0)
  snoozeAlert(openAlerts().find((a) => a.subject_key === 'gluetun')!.id, clock + 60 * MIN)
  take()
  at(31 * MIN)
  assert.deepEqual(take(), ['reminder service_down docker @'])
  assert.equal(snoozeAlert(999_999, clock), null)
})

test('an acknowledged Alert that gets worse reminds again', () => {
  set('gluetun', 'down')
  at(0)
  acknowledge(openAlerts()[0].id)
  take()
  at(31 * MIN)
  assert.deepEqual(take(), [])
  remindAgain('service_down')
  at(5000)
  assert.deepEqual(take(), ['reminder service_down gluetun @'])
})
