import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.SENTINEL_NAS_HOST = '192.0.2.1'
process.env.SENTINEL_NAS_MOUNT = '/mnt/test'
process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-storage-test-${process.pid}.sqlite3`)
const { db } = await import('./db.ts')
const { evaluate, onAlertEvent, openAlerts } = await import('./alerts.ts')
const { noteSynologySpace, sampleVolumes, volumesView } = await import('./storage.ts')

const MIN = 60_000
const events: string[] = []
onAlertEvent((e) => void (/volume_space|fill_forecast/.test(e.alert.rule) && events.push(`${e.type} ${e.alert.rule} ${e.alert.subject_key}${'mention' in e && e.mention ? ' @' : ''}`)))
let clock = Date.now()
const take = () => events.splice(0)
const at = (ms: number) => evaluate((clock += ms))

test("the Synology's space alerts like a Volume's, and is left alone while it cannot be read", () => {
  const TB = 1e12
  const free = (tb: number) => noteSynologySpace(tb * TB, 8 * TB, clock)
  const step = (tb: number | null, ms = MIN) => {
    clock += ms
    if (tb !== null) free(tb)
    at(0)
  }
  step(4)
  step(4, 6 * MIN)
  assert.deepEqual(take(), [])
  // 10% is the higher of the two Warning limits here.
  for (let i = 0; i <= 5; i++) step(0.7)
  assert.deepEqual(take(), ['fired volume_space synology'])
  assert.equal(openAlerts()[0].value, '700.0 GB free (8.8%)')
  // Unreachable: the open Alert stays, and the last figure is shown with its age.
  for (let i = 0; i < 10; i++) step(null)
  assert.deepEqual(take(), [])
  assert.equal(openAlerts().length, 1)
  const v = volumesView(clock).find((x) => x.mount === 'synology')!
  assert.equal(v.freeGb, 700)
  assert.equal(v.staleSince, clock - 10 * MIN)
  step(0.1)
  assert.deepEqual(take(), ['escalated volume_space synology @'])
  step(4)
  assert.deepEqual(take(), ['resolved volume_space synology'])

  // Low when it went away does not count towards a new Alert.
  step(0.7)
  for (let i = 0; i < 10; i++) step(null)
  step(0.7)
  assert.deepEqual(take(), [])
  step(4)
})

test('the Synology is sampled only while it can be read, and warned about 14 days before it is full', () => {
  db.exec('DELETE FROM volume_samples')
  const start = clock
  for (let h = 0; h <= 48; h++) {
    noteSynologySpace(4e12 - h * 15e9, 8e12, start + h * 60 * MIN)
    sampleVolumes(start + h * 60 * MIN)
  }
  sampleVolumes(start + 49 * 60 * MIN)
  assert.equal((db.prepare("SELECT COUNT(*) n FROM volume_samples WHERE mount = 'synology'").get() as { n: number }).n, 49)
  clock = start + 48 * 60 * MIN
  at(0)
  assert.deepEqual(take(), ['fired fill_forecast synology'])
  assert.match(openAlerts()[0].value, /^Full in 9\.1 days$/)
})
