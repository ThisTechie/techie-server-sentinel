// The last 15 minutes of the main metrics, small enough to send to a phone with the state (docs/spec.md §3).
import os from 'node:os'
import { getSettings } from './db.ts'
import { flatten, history, historyFrom, spaceHistory } from './history.ts'
import { containersView } from './hostinfo.ts'
import { ring, WINDOW } from './live.ts'
import { smartView } from './storage.ts'
import type { HistoryRange, LiveMetrics, LiveSample, MetricsView, Recent } from './types.ts'

const STEP = 10
const POINTS = WINDOW / STEP
const KEYS = ['cpu', 'memUsed', 'memCached', 'netLanIn', 'netVpnIn', 'netTsOut', 'tPkg', 'tNvme', 'tMem', 'tAmbient'] as const
/** Older than this, a sample is not what is so now. */
const FRESH = 10

/** The samples of each step, oldest first. */
function stepsOf(samples: LiveSample[], nowSec: number): LiveSample[][] {
  // Steps start at round times, so that an average does not change as the window moves along.
  const last = Math.floor(nowSec / STEP)
  const steps: LiveSample[][] = Array.from({ length: POINTS }, () => [])
  for (const s of samples) steps[Math.floor(s.t / STEP) - last + POINTS - 1]?.push(s)
  const latest = samples.at(-1)
  // The newest step is still filling up, so it says what is so this second.
  if (latest && nowSec - latest.t <= FRESH) steps[POINTS - 1] = [latest]
  return steps
}

const ends = (nowSec: number) => (Math.floor(nowSec / STEP) + 1) * STEP

export function recentFrom(samples: LiveSample[], nowSec: number, memTotal: number): Recent {
  const steps = stepsOf(samples, nowSec)
  const mean = (of: LiveSample[], key: (typeof KEYS)[number]) => {
    const v = of.map((s) => s[key]).filter((x) => x !== null)
    return v.length ? Math.round((10 * v.reduce((a, b) => a + b, 0)) / v.length) / 10 : null
  }
  const latest = samples.at(-1)
  const s = latest && nowSec - latest.t <= FRESH ? latest : null
  return {
    step: STEP,
    until: ends(nowSec),
    at: nowSec,
    memTotal: Math.round(memTotal * 10) / 10,
    series: Object.fromEntries(KEYS.map((k) => [k, steps.map((of) => mean(of, k))])) as Recent['series'],
    now: s ? { load: s.load, clock: Math.round(s.clocks.reduce((a, b) => a + b, 0) / s.clocks.length), fanRpm: s.fanRpm, fanPwm: s.fanPwm && Math.round(s.fanPwm) } : null,
  }
}

export const recentView = (): Recent => recentFrom(ring, Math.floor(Date.now() / 1000), os.totalmem() / 2 ** 30)

/** Every metric over the last 15 minutes, for the app's Metrics page. */
export function liveFrom(samples: LiveSample[], nowSec: number): LiveMetrics {
  const until = ends(nowSec)
  const series: LiveMetrics['series'] = {}
  stepsOf(samples, nowSec).forEach((of, i) => {
    const flat = of.map(flatten)
    for (const k of Object.keys(flat[0] ?? {})) {
      const v = flat.map((f) => f[k]).filter((x) => x !== null)
      if (v.length) (series[k] ??= new Array(POINTS).fill(null))[i] = Math.round((100 * v.reduce((a, b) => a + b, 0)) / v.length) / 100
    }
  })
  return { step: STEP, until, at: nowSec, t: Array.from({ length: POINTS }, (_, i) => until - (POINTS - i) * STEP), series }
}

export const liveView = (): LiveMetrics => liveFrom(ring, Math.floor(Date.now() / 1000))

export async function metricsView(range: HistoryRange): Promise<MetricsView> {
  const limit = (id: string) => getSettings().rules.find((r) => r.id === id)?.threshold ?? null
  const { criticalWarnings: _, ...smart } = smartView()
  return {
    ...(range === '15m' ? liveView() : history(range)),
    memTotal: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    limits: { warn: limit('cpu_temp'), crit: limit('cpu_temp_severe') },
    historyFrom: historyFrom(),
    space: spaceHistory(range),
    smart,
    containers: await containersView(),
  }
}
