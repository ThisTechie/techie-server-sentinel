import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, test } from 'node:test'

process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-maintenance-test-${process.pid}.sqlite3`)
process.env.SENTINEL_TAILNET_NAME = 'host.example.ts.net'
const { db, getSettings, saveSettings } = await import('./db.ts')
const { acknowledge, evaluate, onAlertEvent, openAlerts } = await import('./alerts.ts')
const { SERVICES, blockedBy, runChecks, shownServices, state, vpn } = await import('./services.ts')
const { enqueue, flush, oldestQueued } = await import('./outbox.ts')
const { endMaintenance, isHeld, maintenance, pendingSummary, startMaintenance, summarySent, tickMaintenance, wasHeld } = await import('./maintenance.ts')
const { publicCheck } = await import('./publicCheck.ts')
type Status = import('./types.ts').Status

const MIN = 60_000
let clock = 0
let sent: string[] = []
onAlertEvent((e) => enqueue(e, clock))
const set = (id: string, status: Status, downStreak = status === 'down' ? 3 : 0) => state.set(id, { status, detail: `is ${status}`, lastCheck: clock, downStreak, downMs: 0, since: clock })
const at = (ms: number) => evaluate((clock += ms))
const deliver = () => flush(async (d) => (sent.push(`${d.type} ${d.alert.subject_key}`), 'ok'))

beforeEach(() => {
  if (maintenance()) endMaintenance(clock)
  summarySent()
  db.exec('DELETE FROM alerts; DELETE FROM alert_outbox')
  Object.assign(vpn, { checkedAt: 1, error: null, leak: false })
  clock = Date.now()
  for (const s of SERVICES) set(s.id, 'up')
  at(0)
  sent = []
})

// ---------- Maintenance ----------

test('Maintenance holds messages, and sums up what came and went', async () => {
  startMaintenance(60, clock)
  set('sonarr', 'down')
  set('radarr', 'down')
  at(MIN)
  set('sonarr', 'up')
  at(MIN)
  set('sonarr', 'down')
  at(MIN)
  set('sonarr', 'up')
  at(MIN)
  await deliver()
  assert.deepEqual(sent, [])
  assert.equal(oldestQueued(), null, 'held messages do not count as undeliverable')
  assert.equal(openAlerts().length, 1, 'Alerts are still recorded')

  tickMaintenance(clock)
  assert.ok(maintenance())
  clock += 60 * MIN
  tickMaintenance(clock)
  assert.equal(maintenance(), null)
  const text = pendingSummary()!.text
  assert.match(text, /\*\*Still Firing\*\*\nWarning · Watched Service Down · radarr/)
  assert.match(text, /\*\*Came and went\*\*\nWatched Service Down · sonarr \(2 times\)/)
  await deliver()
  assert.deepEqual(sent, ['fired radarr'])
  assert.equal(wasHeld('service_down', clock - 60 * MIN), true)
  assert.equal(wasHeld('service_down', clock + 1), false)
})

test('an Alert from before Maintenance that ends during it is reported afterwards', async () => {
  set('sonarr', 'down')
  at(0)
  await deliver()
  startMaintenance(60, clock)
  set('sonarr', 'up')
  at(MIN)
  await deliver()
  assert.deepEqual(sent, ['fired sonarr'])
  endMaintenance((clock += MIN))
  await deliver()
  assert.deepEqual(sent, ['fired sonarr', 'resolved sonarr'])
  assert.match(pendingSummary()!.text, /No Alerts were held back/)
})

test('urgent Alerts are not held, and no reminder follows at once', async () => {
  startMaintenance(120, clock)
  vpn.leak = true
  set('gluetun', 'down')
  at(MIN)
  await deliver()
  assert.deepEqual(sent, ['fired gluetun'])
  assert.equal(openAlerts().find((a) => a.rule === 'vpn_leak')!.subject_key, 'gluetun')
  at(31 * MIN)
  await deliver()
  assert.deepEqual(sent, ['fired gluetun', 'reminder gluetun'], 'only the leak reminds')
  acknowledge(openAlerts().find((a) => a.rule === 'vpn_leak')!.id)
  endMaintenance(clock)
  sent = []
  await deliver()
  at(5000)
  await deliver()
  assert.deepEqual(sent.sort(), ['acked gluetun', 'fired gluetun'], 'the held Alert, with no reminder')
})

test('Maintenance can be extended, and has limits', () => {
  const a = startMaintenance(30, clock)
  const b = startMaintenance(60, clock + 10 * MIN)
  assert.equal(b.startedAt, a.startedAt)
  assert.equal(b.until, clock + 70 * MIN)
  assert.throws(() => startMaintenance(1), /5 minutes/)
  assert.throws(() => startMaintenance(NaN))
  assert.equal(isHeld('service_down'), true)
  assert.equal(isHeld('public_exposure'), false)
})

// ---------- public addresses ----------

const ok = { code: 200, ms: 90, certExpires: Date.now() + 60 * 86_400_000 }
const check = (ask: (ip: string) => Promise<typeof ok>, lookup = async () => ['192.0.2.1', '192.0.2.2']) => publicCheck('443/jellyfin', '/jellyfin/health', Date.now(), { lookup, ask })

test('a public address is judged by what a visitor would get', async () => {
  assert.equal((await check(async () => ok)).status, 'up')
  assert.equal((await check(async () => ({ ...ok, code: 401 }))).status, 'up')
  assert.equal((await check(async () => ({ ...ok, code: 404 }))).status, 'down')
  assert.equal((await check(async () => ({ ...ok, code: 502 }))).status, 'down')
  assert.equal((await check(async () => ({ ...ok, certExpires: Date.now() + 3 * 86_400_000 }))).status, 'degraded')
  const fail = (code: string) => Object.assign(new Error('x'), { code })
  assert.equal((await check(async (ip) => { if (ip.endsWith('.1')) throw fail('ECONNREFUSED'); return ok })).status, 'up', 'the second address answers')
  const down = await check(async () => { throw fail('ECONNREFUSED') })
  assert.deepEqual(down, { status: 'down', detail: 'Not reachable from the internet (ECONNREFUSED)' })
  assert.equal((await check(async () => ok, async () => { throw fail('ETIMEOUT') })).status, 'unknown')
  assert.equal((await check(async () => ok, async () => { throw fail('ENOTFOUND') })).status, 'down')
})

test('a public address raises no Alert for a fault that has its own', async () => {
  const def = SERVICES.find((s) => s.id === 'jellyfin-public')!
  set('jellyfin', 'down')
  assert.equal(blockedBy(def), 'Jellyfin')
  // Every public address is blocked here, so nothing reaches the network.
  set('seerr', 'down')
  set('downloader', 'down')
  await runChecks('public')
  const s = state.get('jellyfin-public')!
  assert.equal(s.status, 'unknown')
  assert.match(s.detail, /Jellyfin has a problem/)
  at(0)
  at(11 * MIN)
  assert.deepEqual(openAlerts().map((a) => a.subject_key).sort(), ['downloader', 'jellyfin', 'seerr'])
  set('jellyfin', 'up')
  set('tailscale', 'degraded')
  assert.equal(blockedBy(def), 'Tailscale')
})

test('public addresses are watched only while approved', () => {
  const ids = () => shownServices().map((s) => s.id).filter((id) => id.endsWith('-public'))
  assert.deepEqual(ids(), ['jellyfin-public', 'seerr-public', 'downloader-public'])
  const s = structuredClone(getSettings())
  s.approvedExposures = ['443/jellyfin']
  saveSettings(s)
  assert.deepEqual(ids(), ['jellyfin-public'])
  s.approvedExposures = ['443/jellyfin', '443/downloader', '8443/']
  saveSettings(s)
})
