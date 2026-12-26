import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-recent-test-${process.pid}.sqlite3`)
process.env.SENTINEL_DEV = '1'
const { liveFrom, recentFrom } = await import('./recent.ts')
type Samples = Parameters<typeof recentFrom>[0]

const at = (t: number, cpu: number) =>
  ({ t, cpu, memUsed: 12.34, memCached: 5, netLanIn: 1, netVpnIn: 0, netTsOut: 0.04, tPkg: null, tNvme: 41, tMem: 40, tAmbient: 35, clocks: [800, 1600, 2400, 3200], fanRpm: 1180, fanPwm: 41.2, load: [1, 2, 3] }) as unknown as Samples[number]

test('samples are averaged over 10 seconds, oldest first, with gaps left as gaps', () => {
  const now = 1_800_000_005
  const r = recentFrom([at(now - 900, 99), at(now - 895, 50), at(now - 15, 10), at(now - 13, 21), at(now - 1, 7)], now, 31.27)
  assert.equal(r.until, 1_800_000_010)
  for (const s of Object.values(r.series)) assert.equal(s.length, 90)
  assert.equal(r.series.cpu[0], 50, 'the sample before the window is left out')
  assert.deepEqual(r.series.cpu.slice(-3), [null, 15.5, 7])
  assert.equal(r.at, now)
  assert.equal(r.series.tPkg.at(-1), null)
  assert.equal(r.series.memUsed.at(-1), 12.3)
  assert.equal(r.memTotal, 31.3)
  assert.deepEqual(r.now, { load: [1, 2, 3], clock: 2000, fanRpm: 1180, fanPwm: 41 })
})

test('the newest point is the latest sample, so that it moves every second', () => {
  const r = recentFrom([at(1_800_000_001, 90), at(1_800_000_002, 10)], 1_800_000_003, 32)
  assert.equal(r.series.cpu.at(-1), 10)
  assert.equal(recentFrom([at(1_800_000_001, 90), at(1_800_000_002, 10)], 1_800_000_011, 32).series.cpu.at(-2), 50)
})

test('an average does not change as time passes', () => {
  const samples = Array.from({ length: 60 }, (_, i) => at(1_800_000_000 + i, i))
  const a = recentFrom(samples, 1_800_000_059, 32).series.cpu
  // Two steps later, the same averages are two places further back.
  assert.deepEqual(recentFrom(samples, 1_800_000_073, 32).series.cpu.slice(-8, -3), a.slice(-6, -1))
})

test('nothing is claimed about now when Netdata has stopped answering', () => {
  const r = recentFrom([at(1_800_000_000, 5)], 1_800_000_060, 32)
  assert.equal(r.now, null)
  assert.equal(r.series.cpu.at(-1), null)
  assert.equal(r.series.cpu.at(-7), 5)
  assert.equal(recentFrom([], 1_800_000_000, 32).now, null)
})

test('the live metrics hold every one of them, in the same steps', () => {
  const now = 1_800_000_005
  const s = (t: number, cpu: number) => ({ ...at(t, cpu), threads: [cpu, 1], cpuPlex: null })
  const r = liveFrom([s(now - 15, 10), s(now - 13, 21), s(now - 1, 7)], now)
  assert.equal(r.t.length, 90)
  assert.equal(r.t.at(-1), 1_800_000_000)
  assert.deepEqual(r.series.cpu.slice(-3), [null, 15.5, 7])
  assert.deepEqual(r.series['threads.0'].slice(-2), [15.5, 7])
  assert.equal(r.series['load.2'].at(-1), 3)
  assert.equal(r.series.cpuPlex, undefined, 'nothing was read')
  assert.deepEqual(liveFrom([], now).series, {})
})
