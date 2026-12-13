import { ENV } from './config.ts'
import { fetchJson } from './util.ts'

export interface NdChart {
  name: string
  units: string
  last_updated: number
  dimensions: Record<string, { name: string; value: number | null }>
}

export type NdAll = Record<string, NdChart>

/** Latest value of every chart matching the Netdata simple patterns. */
export function allmetrics(patterns: string[]): Promise<NdAll> {
  const filter = encodeURIComponent(patterns.join(' '))
  return fetchJson<NdAll>(`${ENV.netdataUrl}/api/v1/allmetrics?format=json&filter=${filter}`, {}, 3000)
}

export function dim(all: NdAll, chart: string, d: string): number | null {
  const v = all[chart]?.dimensions[d]?.value
  return v === undefined || v === null || Number.isNaN(v) ? null : v
}

export function dimAbs(all: NdAll, chart: string, d: string): number {
  return Math.abs(dim(all, chart, d) ?? 0)
}

/** Sum of a chart's dimensions, ignoring any named `idle`. */
export function sumDims(all: NdAll, chart: string): number | null {
  const c = all[chart]
  if (!c) return null
  return Object.entries(c.dimensions).reduce((a, [k, x]) => (k === 'idle' ? a : a + Math.abs(x.value ?? 0)), 0)
}

interface NdData {
  labels: string[]
  data: (number | null)[][]
}

/** Averaged history of one chart over the last `seconds`, oldest first. */
export async function chartHistory(chart: string, seconds: number, points: number, dims?: string[]): Promise<{ t: number[]; cols: Record<string, (number | null)[]> }> {
  const q = new URLSearchParams({
    chart,
    after: String(-seconds),
    points: String(points),
    group: 'average',
    format: 'json',
    options: 'abs|flip|seconds',
  })
  if (dims) q.set('dimensions', dims.join('|'))
  const r = await fetchJson<NdData>(`${ENV.netdataUrl}/api/v1/data?${q}`, {}, 8000)
  const t = r.data.map((row) => row[0] as number)
  const cols: Record<string, (number | null)[]> = {}
  r.labels.slice(1).forEach((label, i) => {
    cols[label] = r.data.map((row) => row[i + 1])
  })
  return { t, cols }
}

export async function netdataInfo(): Promise<{ version: string }> {
  return fetchJson<{ version: string }>(`${ENV.netdataUrl}/api/v1/info`, {}, 3000)
}
