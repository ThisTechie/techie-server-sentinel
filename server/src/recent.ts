// The last 15 minutes of the main metrics, small enough to send to a phone with the state (docs/spec.md §3).
import os from 'node:os'
import { ring, WINDOW } from './live.ts'
import type { LiveSample, Recent } from './types.ts'

const STEP = 10
const POINTS = WINDOW / STEP
const KEYS = ['cpu', 'memUsed', 'memCached', 'netLanIn', 'netVpnIn', 'netTsOut', 'tPkg', 'tNvme', 'tMem', 'tAmbient'] as const
/** Older than this, a sample is not what is so now. */
const FRESH = 10

export function recentFrom(samples: LiveSample[], nowSec: number, memTotal: number): Recent {
  // Steps start at round times, so that an average does not change as the window moves along.
  const last = Math.floor(nowSec / STEP)
  const steps: LiveSample[][] = Array.from({ length: POINTS }, () => [])
  for (const s of samples) steps[Math.floor(s.t / STEP) - last + POINTS - 1]?.push(s)
  const mean = (of: LiveSample[], key: (typeof KEYS)[number]) => {
    const v = of.map((s) => s[key]).filter((x) => x !== null)
    return v.length ? Math.round((10 * v.reduce((a, b) => a + b, 0)) / v.length) / 10 : null
  }
  const latest = samples.at(-1)
  const s = latest && nowSec - latest.t <= FRESH ? latest : null
  // The newest step is still filling up, so it says what is so this second.
  const point = (of: LiveSample[], i: number, k: (typeof KEYS)[number]) => mean(s && i === POINTS - 1 ? [s] : of, k)
  return {
    step: STEP,
    until: (last + 1) * STEP,
    at: nowSec,
    memTotal: Math.round(memTotal * 10) / 10,
    series: Object.fromEntries(KEYS.map((k) => [k, steps.map((of, i) => point(of, i, k))])) as Recent['series'],
    now: s ? { load: s.load, clock: Math.round(s.clocks.reduce((a, b) => a + b, 0) / s.clocks.length), fanRpm: s.fanRpm, fanPwm: s.fanPwm && Math.round(s.fanPwm) } : null,
  }
}

export const recentView = (): Recent => recentFrom(ring, Math.floor(Date.now() / 1000), os.totalmem() / 2 ** 30)
