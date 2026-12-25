import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-test-${process.pid}.sqlite3`)
const { parseAptSimulation, newerVersion } = await import('./updates.ts')
const { parseServeStatus } = await import('./exposure.ts')
const { ampOutcome, downloaderOutcome } = await import('./services.ts')
const { cpuShare } = await import('./apps.ts')
const { fillForecast } = await import('./storage.ts')
const { history, rollHours, spaceHistory } = await import('./history.ts')
const { db, prune, recordVolume } = await import('./db.ts')

test('apt simulation: versions and Security Updates', () => {
  const out = [
    'Inst libbluetooth3 [5.85-4ubuntu0.4] (5.85-4ubuntu0.5 Ubuntu:26.04/resolute-updates [amd64])',
    'Inst openssl [3.4.1-1ubuntu1] (3.4.1-1ubuntu1.2 Ubuntu:26.04/resolute-updates, Ubuntu:26.04/resolute-security [amd64])',
    'Inst newpkg (1.0 Ubuntu:26.04/resolute [amd64])',
    'Conf libbluetooth3 (5.85-4ubuntu0.5 Ubuntu:26.04/resolute-updates [amd64])',
  ].join('\n')
  assert.deepEqual(parseAptSimulation(out), [
    { source: 'apt', name: 'libbluetooth3', from: '5.85-4ubuntu0.4', to: '5.85-4ubuntu0.5', security: false },
    { source: 'apt', name: 'openssl', from: '3.4.1-1ubuntu1', to: '3.4.1-1ubuntu1.2', security: true },
    { source: 'apt', name: 'newpkg', from: '(new)', to: '1.0', security: false },
  ])
})

test('version comparison ignores nightly suffixes', () => {
  assert.equal(newerVersion('1.104.7', '1.106.4'), true)
  assert.equal(newerVersion('v2.13.0-12-nightly', 'v2.13.0'), false)
  assert.equal(newerVersion('2.13.0', 'v2.12.9'), false)
  assert.equal(newerVersion('1.2', '1.2.1'), true)
})

test('Funnel: approved, unapproved and the Dashboard itself', () => {
  const st = {
    TCP: { '443': { HTTPS: true }, '8443': { HTTPS: true }, '8445': { HTTPS: true } },
    Web: {
      'host:443': { Handlers: { '/jellyfin': { Proxy: 'http://127.0.0.1:8096' }, '/x': { Proxy: 'http://127.0.0.1:9000' } } },
      'host:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:5055' } } },
      'host:8445': { Handlers: { '/': { Proxy: 'http://127.0.0.1:5199' } } },
    },
    AllowFunnel: { 'host:443': true, 'host:8443': true, 'host:8445': false },
  }
  const r = parseServeStatus(st, ['443/jellyfin', '8443/'], 8445)
  assert.equal(r.selfExposed, false)
  assert.deepEqual(r.exposures, [
    { address: '443/jellyfin', serves: 'Jellyfin', approved: true },
    { address: '443/x', serves: 'http://127.0.0.1:9000', approved: false },
    { address: '8443/', serves: 'Seerr', approved: true },
  ])
  st.AllowFunnel['host:8445'] = true
  const r2 = parseServeStatus(st, ['443/jellyfin', '8443/', '8445/'], 8445)
  assert.equal(r2.selfExposed, true)
  assert.equal(r2.exposures.find((e) => e.address === '8445/')?.approved, false)
})

test('Techie Downloader: its own problems mean Degraded, with the reason', () => {
  assert.deepEqual(downloaderOutcome({ status: 'ok', problems: [], yt_dlp: '2026.12.12' }), { status: 'up', detail: 'Healthy, yt-dlp 2026.12.12' })
  assert.deepEqual(downloaderOutcome({ status: 'degraded', problems: ['Premium sign-in needs renewing', 'yt-dlp update failed'], yt_dlp: null }), {
    status: 'degraded',
    detail: 'Premium sign-in needs renewing. yt-dlp update failed',
  })
})

test('Fill Forecast needs a day of data and a falling trend', () => {
  const h = 3_600_000
  const falling = Array.from({ length: 30 }, (_, i) => ({ ts: i * h, free: 100e9 - i * 1e9 }))
  const days = fillForecast(falling)!
  assert.ok(Math.abs(days - 71 / 24) < 0.01, `got ${days}`)
  assert.equal(fillForecast(falling.slice(0, 10)), null)
  assert.equal(fillForecast(falling.map((s) => ({ ...s, free: 100e9 }))), null)
})

test('history averages minutes into buckets and leaves gaps null', () => {
  const now = 1_800_000_000
  const insert = db.prepare('INSERT OR REPLACE INTO metric_minutes (ts, json) VALUES (?, ?)')
  insert.run(now - 120, JSON.stringify({ cpu: 10, 'threads.0': 5 }))
  insert.run(now - 60, JSON.stringify({ cpu: 30, 'threads.0': 7 }))
  const h = history('1h', now)
  assert.equal(h.t.length, 60)
  const vals = h.series.cpu.filter((v) => v !== null)
  assert.deepEqual(vals, [10, 30])
  assert.equal(h.series.cpu[0], null)
})

test('hours are summed up once, keep the peaks, and outlive their minutes', () => {
  db.exec('DELETE FROM metric_minutes; DELETE FROM metric_hours')
  const HOUR = 3600
  const now = 1_800_000_000 - (1_800_000_000 % HOUR) + 600
  const insert = db.prepare('INSERT OR REPLACE INTO metric_minutes (ts, json) VALUES (?, ?)')
  // Three whole hours 20 days ago, then ten minutes of the hour under way.
  const old = now - 600 - 20 * 24 * HOUR
  for (let m = 0; m < 180; m++) insert.run(old + m * 60, JSON.stringify({ cpu: m === 70 ? 100 : 10, memAvail: m === 70 ? 1 : 20, tMem: null }))
  for (let m = 0; m < 10; m++) insert.run(now - 600 + m * 60, JSON.stringify({ cpu: 50, memAvail: 5 }))
  rollHours(now)
  rollHours(now)
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n
  assert.equal(count('metric_hours'), 3)
  prune(now * 1000)
  assert.equal(count('metric_minutes'), 10)
  assert.equal(count('metric_hours'), 3)

  const h = history('30d', now)
  assert.equal(h.t.length, 360)
  assert.ok(h.t.at(-1)! <= now && now - h.t.at(-1)! < 2 * HOUR)
  assert.equal(Math.max(...h.peaks!.cpu.map((v) => v ?? 0)), 100)
  assert.equal(Math.min(...h.peaks!.memAvail.map((v) => v ?? 99)), 1)
  assert.equal(h.series.cpu.at(-1), 50)
  assert.equal(h.series.cpu.filter((v) => v !== null).length, 3)
  assert.equal(h.series.tMem, undefined)
  // Weighted by minutes: 180 minutes with one at 100.
  const total = h.series.cpu.slice(0, -1).filter((v) => v !== null)
  assert.ok(Math.max(...(total as number[])) < 12)

  for (const [range, step] of [['90d', 6 * HOUR], ['1y', 24 * HOUR], ['all', 24 * HOUR]] as const) {
    const r = history(range, now)
    assert.equal(r.t[1] - r.t[0], step)
    assert.equal(Math.max(...r.peaks!.cpu.map((v) => v ?? 0)), 100, range)
  }
  assert.equal(history('1y', now).t.length, 365)
  assert.equal(history('7d', now).peaks, undefined)
})

test('all time uses whole days and stays near 360 points after years', () => {
  db.exec('DELETE FROM metric_hours')
  const now = 1_800_000_000
  db.prepare('INSERT INTO metric_hours (ts, minutes, json) VALUES (?, 60, ?)').run(now - (now % 3600) - 5 * 365 * 86_400, JSON.stringify([{ cpu: 1 }, { cpu: 2 }]))
  const h = history('all', now)
  assert.equal((h.t[1] - h.t[0]) % 86_400, 0)
  assert.ok(h.t.length > 280 && h.t.length <= 361, `${h.t.length}`)
  assert.equal(h.series.cpu.filter((v) => v !== null).length, 1)
})

test('free space is thinned to one sample an hour after 8 days, and never deleted', () => {
  db.exec('DELETE FROM volume_samples')
  const now = Date.now() - (Date.now() % 3_600_000)
  const hour = 3_600_000
  for (const day of [400, 30, 1]) for (let i = 0; i < 12; i++) recordVolume('/', now - day * 24 * hour + (i * hour) / 6, 100e9, 200e9)
  prune(now)
  prune(now)
  const left = (from: number, to: number) => (db.prepare('SELECT COUNT(*) n FROM volume_samples WHERE ts >= ? AND ts < ?').get(now - from * 24 * hour, now - to * 24 * hour) as { n: number }).n
  assert.equal(left(400, 399), 12)
  assert.equal(left(30, 29), 2)
  assert.equal(left(1, 0), 12)
  for (const r of ['15m', '7d', '90d', 'all'] as const) assert.ok(spaceHistory(r, now / 1000).t.length > 70, r)
})

test('update commands are built only from safe names', async () => {
  const { howToFor, howToAll } = await import('./howto.ts')
  const apt = howToFor({ source: 'apt', name: 'libbluetooth3', from: '1', to: '2', security: true })
  assert.deepEqual(apt.commands, ['sudo apt update', 'sudo apt install --only-upgrade libbluetooth3'])
  assert.ok(apt.notes.some((n) => n.includes('unattended-upgrades')))
  assert.equal(howToFor({ source: 'apt', name: 'x; rm -rf /', from: '1', to: '2' }).commands.length, 0)
  assert.equal(howToFor({ source: 'snap', name: '$(id)', from: '1', to: '2' }).commands.length, 0)
  assert.equal(howToFor({ source: 'firmware', name: 'UEFI dbx', from: '1', to: '2', deviceId: 'abc && reboot' }).commands.length, 0)
  assert.deepEqual(howToFor({ source: 'firmware', name: 'UEFI dbx', from: '1', to: '2', deviceId: '362301da643102b9f38477387e2193e57abaa590' }).commands.at(-1), 'sudo fwupdmgr update 362301da643102b9f38477387e2193e57abaa590')

  const gluetun = { source: 'container', name: 'gluetun', from: 'latest', to: 'x', compose: { dir: '/opt/servarr', service: 'gluetun', dependents: ['qbittorrent'] } }
  const sonarr = { source: 'container', name: 'sonarr', from: 'latest', to: 'x', compose: { dir: '/opt/servarr', service: 'sonarr', dependents: [] } }
  const amp = { source: 'container', name: 'AMP_AIVServer01', from: 'latest', to: 'x' }
  assert.deepEqual(howToFor(gluetun).commands, ['cd /opt/servarr && docker compose pull gluetun && docker compose up -d gluetun qbittorrent'])
  assert.equal(howToFor(amp).commands.length, 0)
  const all = howToAll('container', [gluetun, sonarr, amp])!
  assert.deepEqual(all.commands, ['cd /opt/servarr && docker compose pull gluetun sonarr && docker compose up -d gluetun qbittorrent sonarr'])
  assert.ok(all.notes.some((n) => n.startsWith('AMP_AIVServer01')))
  assert.equal(howToFor({ ...sonarr, compose: { dir: '/opt/my dir', service: 'sonarr', dependents: [] } }).commands.length, 0)

  assert.deepEqual(howToFor({ source: 'tailscale', name: 'tailscale', from: '1', to: '2', installedBy: 'apt' }).commands.at(-1), 'sudo apt install --only-upgrade tailscale')
  assert.equal(howToAll('apt', [{ source: 'apt', name: 'a', from: '1', to: '2' }]), null)
})

test('AMP is judged together with the unit that starts and stops it', () => {
  const up = { status: 'up', detail: 'Container up' } as const
  const down = { status: 'down', detail: 'Container exited' } as const
  assert.equal(ampOutcome(up, 'active'), up)
  assert.equal(ampOutcome(up, null), up)
  assert.equal(ampOutcome(up, 'failed').status, 'degraded')
  assert.equal(ampOutcome(down, 'active'), down)
  assert.match(ampOutcome(down, 'failed').detail, /^ampinstmgr failed/)
})

test('CPU of an app is a share of all threads, and unknown across a restart', () => {
  // Two threads busy for a second, out of eight.
  assert.equal(cpuShare({ ms: 1000, usec: 5_000_000 }, { ms: 2000, usec: 7_000_000 }, 8), 25)
  assert.equal(cpuShare({ ms: 1000, usec: 5_000_000 }, { ms: 2000, usec: 10 }, 8), null)
  assert.equal(cpuShare({ ms: 1000, usec: null }, { ms: 2000, usec: 10 }, 8), null)
  assert.equal(cpuShare(undefined, { ms: 2000, usec: 10 }, 8), null)
})
