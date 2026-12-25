import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-updates-test-${process.pid}.sqlite3`)
const { firstMarked, newerTags, noteSecurity, parseRef, twice } = await import('./updates.ts')
const { howToAll, howToFor } = await import('./howto.ts')
const { addMediaErrors, recentMediaErrors } = await import('./storage.ts')
const { buildReport, dueReports, markSent } = await import('./reports.ts')
const { shownServices } = await import('./services.ts')
const { getSettings, kvSet, recordCheck, saveSettings } = await import('./db.ts')

test('newer image tags have the same shape, and the highest comes first', () => {
  const tags = ['latest', '5.3.0', '5.3.1', '5.10.0', '5.4.0-beta1', 'v5.9.9', '5.4', '4.6.7', 'amd64-5.9.0', '20.04.1']
  assert.deepEqual(newerTags('5.3.0', tags), ['20.04.1', '5.10.0', '5.3.1'])
  assert.deepEqual(newerTags('v3', ['v2', 'v3', 'v4', 'v3.1']), ['v4'])
  assert.deepEqual(newerTags('4.0.1.2-ls300', ['4.0.1.2-ls301', '4.0.1.3', '4x0y1z2-ls400']), ['4.0.1.2-ls301'])
  assert.deepEqual(newerTags('latest', tags), [])
})

test('a lost connection is tried once more', async () => {
  let n = 0
  assert.equal(await twice(async () => { if (++n < 2) throw new Error('timeout'); return n }, 1), 2)
  await assert.rejects(twice(async () => { n++; throw new Error('timeout') }, 1))
  assert.equal(n, 4)
})

test('image names are read the way Docker reads them', () => {
  assert.deepEqual(parseRef('docker.io/cubecoders/ampbase:java'), { registry: 'registry-1.docker.io', repo: 'cubecoders/ampbase', tag: 'java' })
  assert.deepEqual(parseRef('docker.io/redis:7'), { registry: 'registry-1.docker.io', repo: 'library/redis', tag: '7' })
  assert.deepEqual(parseRef('redis'), { registry: 'registry-1.docker.io', repo: 'library/redis', tag: 'latest' })
  assert.deepEqual(parseRef('ghcr.io/a/b:v1'), { registry: 'ghcr.io', repo: 'a/b', tag: 'v1' })
})

test('a new version of a pinned image says to change the tag first', () => {
  const u = { source: 'container', name: 'radarr', from: '7.1.1', to: '7.1.2', newTag: true, compose: { dir: '/opt/servarr', service: 'radarr', dependents: [] } }
  const h = howToFor(u)
  assert.deepEqual(h.commands, ['cd /opt/servarr && docker compose pull radarr && docker compose up -d radarr'])
  assert.match(h.notes[0], /from `7\.1\.1` to `7\.1\.2`/)
  assert.equal(howToAll('container', [u, { ...u, name: 'sonarr', compose: { ...u.compose, service: 'sonarr' } }])!.notes.filter((n) => n.startsWith('First change')).length, 2)
  assert.equal(howToFor({ ...u, to: '7.1.2; reboot' }).commands.length, 0)
})

test('a Security Update keeps its age when a newer version replaces it', () => {
  const up = (name: string, to: string) => ({ source: 'apt', name, from: '1', to, security: true })
  const seen: Record<string, number> = { 'apt:openssl:3.0-1': 100, 'apt:curl:8': 50, 'snap:x': 7 }
  noteSecurity(seen, 'apt', [up('openssl', '3.0-2'), up('bash', '5')], 900)
  assert.deepEqual(seen, { 'apt:openssl': 100, 'apt:bash': 900, 'snap:x': 7 })
  noteSecurity(seen, 'apt', [up('openssl', '3.0-3')], 1000)
  assert.deepEqual(seen, { 'apt:openssl': 100, 'snap:x': 7 })
})

test('waiting for a reboot is timed from the first package that needed it', () => {
  assert.equal(firstMarked(null, 500, 100), 500)
  assert.equal(firstMarked(500, 900, 100), 500)
  assert.equal(firstMarked(500, 900, 600), 900, 'the Host has rebooted since')
  assert.equal(firstMarked(500, null, 100), null)
})

test('media errors add up and are remembered for 30 days', () => {
  const none = { total: 0, lastAt: null, checkedAt: 0 }
  const one = addMediaErrors(none, 1 / 3600, 3600, 1000)
  assert.deepEqual(one, { total: 1, lastAt: 1000, checkedAt: 1000 })
  assert.deepEqual(addMediaErrors(one, 0, 3600, 2000), { total: 1, lastAt: 1000, checkedAt: 2000 })
  const day = 86_400_000
  kvSet('smart.mediaErrors', { total: 1, lastAt: 10 * day, checkedAt: 10 * day })
  assert.equal(recentMediaErrors(39 * day), true)
  assert.equal(recentMediaErrors(41 * day), false)
})

test('a Report says which services were not checked', () => {
  const uptime = () => buildReport('daily').sections.find((s) => s.name === 'Service uptime')!.lines
  assert.deepEqual(uptime(), ['No services were checked.'])
  recordCheck('plex', Date.now(), 'up', '')
  recordCheck('jellyfin', Date.now(), 'down', '')
  const l = uptime()
  assert.equal(l[0], `1 of ${shownServices().length} services at 100%.`)
  assert.match(l[1], /^Jellyfin: 0\.00%/)
  assert.match(l[2], /^Not checked: .*Sonarr|^Not checked: .*sonarr/)
})

test('a Report stays due until it is marked as sent', () => {
  const s = structuredClone(getSettings())
  Object.assign(s.reports, { daily: true, weekly: false, dailyTime: '09:00' })
  saveSettings(s)
  const at = (h: number, m = 0) => new Date(2026, 11, 24, h, m)
  assert.deepEqual(dueReports(at(8, 59)), [])
  assert.deepEqual(dueReports(at(9)), ['daily'])
  assert.deepEqual(dueReports(at(14)), ['daily'])
  assert.deepEqual(dueReports(at(15, 1)), [])
  markSent('daily', at(14))
  assert.deepEqual(dueReports(at(14, 1)), [])
})
