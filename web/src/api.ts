// The Dashboard's view of Sentinel: polled state, the live feed and API calls.
import { useEffect, useState, useSyncExternalStore } from 'react'
import type {
  Alert,
  BackupSettings,
  BackupView,
  History,
  HistoryRange,
  LiveSample,
  MediaQuality,
  MediaRequester,
  MediaView,
  PhonesView,
  Settings,
  SettingsPayload,
  Snapshot,
  SpaceHistory,
  Status,
  TvAppInterval,
  TvAppView,
  WatchedService,
} from '../../server/src/types'

export type * from '../../server/src/types'

export const STATUS_LABEL: Record<Status, string> = { up: 'Up', degraded: 'Degraded', down: 'Down', unknown: 'Unknown' }
export const THREADS = 8
export const CORES = 4
export const WINDOW = 900
export type Range = HistoryRange
/** Made of hourly averages, which change slowly. */
export const LONG_RANGES: Range[] = ['30d', '90d', '1y', 'all']

/** "copying files, 40%" */
export const backupStep = (b: { step: string | null; percent: number | null }) =>
  [b.step && b.step[0].toLowerCase() + b.step.slice(1), b.percent !== null && `${b.percent}%`].filter(Boolean).join(', ')

// ---------- requests ----------

export class ApiError extends Error {}
/** The chosen quality is Too big; the message says how big. */
export class NeedsConfirmation extends ApiError {}

async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = (await r.json().catch(() => ({}))) as T & { error?: string; needsConfirmation?: boolean }
  if (data.needsConfirmation) throw new NeedsConfirmation(data.error ?? 'Too big')
  if (!r.ok) throw new ApiError(data.error ?? `HTTP ${r.status}`)
  return data
}

export const api = {
  ack: (id: number) => call('POST', `/api/alerts/${id}/ack`).then(refreshState),
  olderAlerts: (before: number, id: number) => call<{ alerts: Alert[]; more: boolean }>('GET', `/api/alerts/older?before=${before}&id=${id}`),
  /** One Alert's subject, or a whole rule. */
  snooze: (what: { alert: number } | { rule: string }, hours: number) => call('POST', '/api/snoozes', { ...what, hours }).then(refreshState),
  /** 0 ends it. */
  maintenance: (minutes: number) => call('POST', '/api/maintenance', { minutes }).then(refreshState),
  wakeHomePc: () => call('POST', '/api/home-pc/wake').then(refreshState),
  unsnooze: (rule: string, subject = '') => call('DELETE', `/api/snoozes/${encodeURIComponent(rule)}?subject=${encodeURIComponent(subject)}`).then(refreshState),
  settings: () => call<SettingsPayload>('GET', '/api/settings'),
  saveSettings: (s: Settings, revision: string) => call<SettingsPayload>('PUT', '/api/settings', s, { 'If-Match': revision }).then((p) => (refreshState(), p)),
  reportNow: (kind: 'daily' | 'weekly') => call<{ sent: boolean }>('POST', `/api/reports/${kind}`),
  checkUpdates: () => call('POST', '/api/updates/check'),
  tvApp: () => call<TvAppView | null>('GET', '/api/tv-app'),
  tvAppInterval: (interval: TvAppInterval) => call<TvAppView>('PUT', '/api/tv-app', { interval }),
  installTvApp: (version: string, confirmed: boolean) => call<TvAppView>('POST', '/api/tv-app/install', { version, confirmed }),
  skipTvApp: (version: string) => call<TvAppView>('POST', '/api/tv-app/skip', { version }),
  unskipTvApp: () => call<TvAppView>('DELETE', '/api/tv-app/skip'),
  media: () => call<MediaView>('GET', '/api/media'),
  decide: (id: number, choice: MediaQuality | 'deny', opts: { reason?: string; confirmed?: boolean } = {}) => call('POST', `/api/media/requests/${id}/decide`, { choice, ...opts }),
  requesters: () => call<MediaRequester[]>('GET', '/api/media/requesters'),
  testMessage: (discordId: string) => call<{ result: 'sent' | 'refused' | 'offline' }>('POST', '/api/media/test-message', { discordId }),
  phones: () => call<PhonesView>('GET', '/api/phones'),
  testPhone: (id: string) => call<PhonesView>('POST', `/api/phones/${id}/test`),
  removePhone: (id: string) => call<PhonesView>('DELETE', `/api/phones/${id}`),
  unpairPhone: (id: string) => call<PhonesView>('DELETE', `/api/remote/${id}`),
  backup: () => call<BackupView>('GET', '/api/backup'),
  saveBackup: (s: BackupSettings) => call<BackupView>('PUT', '/api/backup', s),
  pauseBackup: (days: number) => call<BackupView>('POST', '/api/backup/pause', { days }),
  runBackup: (confirmed: boolean) => call<BackupView>('POST', '/api/backup/run', { confirmed }),
  history: (range: Range) => call<History>('GET', `/api/history?range=${range}`),
  space: (range: Range) => call<SpaceHistory>('GET', `/api/space?range=${range}`),
}

// ---------- polled state ----------

let snap: Snapshot | null = null
let stateError: string | null = null
const stateListeners = new Set<() => void>()
let stateTimer: number | undefined

export async function refreshState(): Promise<void> {
  try {
    snap = await call<Snapshot>('GET', '/api/state')
    stateError = null
  } catch (e) {
    stateError = e instanceof Error ? e.message : String(e)
  }
  stateListeners.forEach((f) => f())
}

function subscribeState(cb: () => void) {
  stateListeners.add(cb)
  if (stateListeners.size === 1) {
    void refreshState()
    stateTimer = window.setInterval(refreshState, 5000)
  }
  return () => {
    stateListeners.delete(cb)
    if (!stateListeners.size) window.clearInterval(stateTimer)
  }
}

export function useSnapshot(): { snap: Snapshot | null; error: string | null } {
  const s = useSyncExternalStore(subscribeState, () => snap)
  const e = useSyncExternalStore(subscribeState, () => stateError)
  return { snap: s, error: e }
}

const RANK: Record<Status, number> = { up: 0, unknown: 1, degraded: 2, down: 3 }
export function rollup(services: WatchedService[], ids?: string[]): Status {
  const pick = ids ? services.filter((s) => ids.includes(s.id)) : services
  return pick.map((s) => s.status).reduce<Status>((a, b) => (RANK[b] > RANK[a] ? b : a), 'up')
}

// ---------- live feed ----------

type Arr = (number | null)[]
export interface LiveSeries {
  t: number[]
  cpu: Arr
  threads: Arr[]
  clocks: Arr[]
  psiCpu: Arr
  cpuJellyfin: Arr
  cpuPlex: Arr
  cpuTailscale: Arr
  viewers: Arr
  memUsed: Arr
  memCached: Arr
  memAvail: Arr
  swap: Arr
  psiMem: Arr
  tPkg: Arr
  tCores: Arr[]
  tNvme: Arr
  tMem: Arr
  tAmbient: Arr
  fanRpm: Arr
  fanPwm: Arr
  diskRead: Arr
  diskWrite: Arr
  iops: Arr
  netLanIn: Arr
  netLanOut: Arr
  netTsIn: Arr
  netTsOut: Arr
  netVpnIn: Arr
  netVpnOut: Arr
  load: [number, number, number]
  /** Long ranges only: the worst one-minute average within each point. */
  peaks?: LiveSeries
}

const SCALARS = ['cpu', 'psiCpu', 'cpuJellyfin', 'cpuPlex', 'cpuTailscale', 'viewers', 'memUsed', 'memCached', 'memAvail', 'swap', 'psiMem', 'tPkg', 'tNvme', 'tMem', 'tAmbient', 'fanRpm', 'fanPwm', 'diskRead', 'diskWrite', 'iops', 'netLanIn', 'netLanOut', 'netTsIn', 'netTsOut', 'netVpnIn', 'netVpnOut'] as const
const ARRAYS = { threads: THREADS, clocks: CORES, tCores: CORES } as const

function emptySeries(): LiveSeries {
  const s = { t: [], load: [0, 0, 0] } as unknown as LiveSeries
  for (const k of SCALARS) s[k] = []
  for (const [k, n] of Object.entries(ARRAYS)) s[k as keyof typeof ARRAYS] = Array.from({ length: n }, () => [])
  return s
}

const live = emptySeries()
let version = 0
let feedOk = false
let lastSampleAt = 0
const liveListeners = new Set<() => void>()
let source: EventSource | null = null

function push(s: LiveSample) {
  const add = (a: Arr | number[], v: number | null) => {
    ;(a as Arr).push(v)
    if (a.length > WINDOW) a.shift()
  }
  add(live.t, s.t)
  for (const k of SCALARS) add(live[k], s[k] ?? null)
  for (const k of Object.keys(ARRAYS) as (keyof typeof ARRAYS)[]) live[k].forEach((a, i) => add(a, s[k][i] ?? null))
  live.load = s.load
  lastSampleAt = Date.now()
}

function notifyLive() {
  version++
  liveListeners.forEach((f) => f())
}

function connect() {
  source = new EventSource('/api/live')
  source.addEventListener('init', (e) => {
    Object.assign(live, emptySeries())
    for (const s of JSON.parse((e as MessageEvent).data) as LiveSample[]) push(s)
    feedOk = live.t.length > 0
    notifyLive()
  })
  source.onmessage = (e) => {
    push(JSON.parse(e.data) as LiveSample)
    feedOk = true
    notifyLive()
  }
}

// The feed is "lost" if no sample arrives for 5 s, whether the stream or Netdata is at fault.
window.setInterval(() => {
  const ok = Date.now() - lastSampleAt < 5000
  if (ok !== feedOk) {
    feedOk = ok
    notifyLive()
  }
}, 1000)

export function useLive(): { live: LiveSeries; version: number; feedOk: boolean } {
  const v = useSyncExternalStore(
    (cb) => {
      liveListeners.add(cb)
      if (!source) connect()
      return () => liveListeners.delete(cb)
    },
    () => version,
  )
  return { live, version: v, feedOk }
}

// ---------- history ----------

/** Converts server history into the same shape as the live series. */
export function toSeries(h: History): LiveSeries {
  const s = emptySeries()
  s.t = h.t
  if (h.peaks) s.peaks = toSeries({ t: h.t, series: h.peaks })
  const n = h.t.length
  const col = (k: string): Arr => h.series[k] ?? new Array(n).fill(null)
  for (const k of SCALARS) s[k] = col(k)
  for (const [k, count] of Object.entries(ARRAYS)) s[k as keyof typeof ARRAYS] = Array.from({ length: count }, (_, i) => col(`${k}.${i}`))
  return s
}

export function useHistory(range: Range): { data: LiveSeries | null; loading: boolean; error: string | null } {
  const [state, setState] = useState<{ data: LiveSeries | null; loading: boolean; error: string | null }>({ data: null, loading: false, error: null })
  useEffect(() => {
    if (range === '15m') return setState({ data: null, loading: false, error: null })
    let cancelled = false
    setState((s) => ({ ...s, loading: true }))
    const load = () =>
      api
        .history(range)
        .then((h) => !cancelled && setState({ data: toSeries(h), loading: false, error: null }))
        .catch((e) => !cancelled && setState({ data: null, loading: false, error: String(e.message ?? e) }))
    void load()
    const t = window.setInterval(load, LONG_RANGES.includes(range) ? 600_000 : 60_000)
    return () => {
      cancelled = true
      window.clearInterval(t)
    }
  }, [range])
  return state
}

export function useSpace(range: Range): { data: SpaceHistory | null; error: string | null } {
  const [state, setState] = useState<{ data: SpaceHistory | null; error: string | null }>({ data: null, error: null })
  useEffect(() => {
    let cancelled = false
    const load = () =>
      api
        .space(range)
        .then((data) => !cancelled && setState({ data, error: null }))
        .catch((e: Error) => !cancelled && setState({ data: null, error: e.message }))
    void load()
    const t = window.setInterval(load, 600_000)
    return () => {
      cancelled = true
      window.clearInterval(t)
    }
  }, [range])
  return state
}

// ---------- formatting ----------

export function lastOf(a: (number | null)[]): number | null {
  for (let i = a.length - 1; i >= 0; i--) if (a[i] !== null && a[i] !== undefined) return a[i]
  return null
}

export function fmt(v: number | null | undefined, digits = 0, unit = ''): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '–' : `${v.toFixed(digits)}${unit}`
}

/** "4.8 TB", "42 GB" or "0.9 GB". */
export const fmtSize = (gb: number) => (gb >= 1000 ? `${(gb / 1000).toFixed(1)} TB` : `${gb.toFixed(gb >= 10 ? 0 : 1)} GB`)

export function ago(ms: number | null): string {
  if (!ms) return 'never'
  const d = Math.max(0, Date.now() - ms) / 1000
  if (d < 60) return `${Math.round(d)} s ago`
  if (d < 3600) return `${Math.round(d / 60)} min ago`
  if (d < 86400) return `${Math.round(d / 3600)} h ago`
  return `${Math.round(d / 86400)} d ago`
}

export function duration(ms: number): string {
  const m = Math.floor(ms / 60000)
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  const mm = m % 60
  if (d) return `${d} d ${h} h`
  if (h) return `${h} h ${mm} min`
  return `${mm} min`
}
