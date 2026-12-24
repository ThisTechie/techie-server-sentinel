// Works out where an approved Request is, and what is wrong with it. Pure: no I/O.
import type { MediaStage } from './types.ts'

export interface TorrentFact {
  hash: string
  state: string
  progress: number
  /** Bytes still to download. */
  left: number
  /** Bytes per second. */
  speed: number
  /** qBittorrent's own estimate in seconds, or null when it has none. */
  eta: number | null
}

export interface QueueFact {
  hash: string | null
  /** The download is finished and Radarr or Sonarr is copying it, or trying to. */
  importing: boolean
  /** The copy has begun, rather than waiting its turn. */
  copying: boolean
  /** Why the copy cannot proceed, if it cannot. */
  importError: string | null
  torrent: TorrentFact | null
}

/** The movie, or one requested episode. */
export interface Unit {
  key: string
  released: boolean
  releasedAt: number | null
  hasFile: boolean
  inJellyfin: boolean
  queue: QueueFact | null
}

/** What Sentinel remembers between polls, to know how long a condition has lasted. */
export interface Memory {
  /** Condition key to when it began. */
  since: Record<string, number>
  /** Unit key to when it was last in the queue or on disk. */
  active: Record<string, number>
  /** Torrent hash to its furthest progress and when it got there. */
  progress: Record<string, { p: number; at: number }>
}

export const emptyMemory = (): Memory => ({ since: {}, active: {}, progress: {} })

/** A condition that becomes a problem once it has lasted as long as its Alert Rule allows. */
export interface Trouble {
  rule: string
  since: number
  /** How many units are affected. */
  count: number
  detail: string
}

/** How the copy to the Synology is going. `copied` means only Jellyfin still has to add it. */
export interface CopyState {
  phase: 'waiting' | 'copying' | 'copied'
  /** The movie, or episodes, still to be copied. */
  left: number
}

export interface Assessment {
  stage: MediaStage
  progress: number | null
  /** Seconds of downloading left, or null when that cannot be told. */
  secondsLeft: number | null
  /** Only while transferring. */
  copy: CopyState | null
  have: number
  aired: number
  total: number
  /** Everything released can be watched. */
  ready: boolean
  /** Ready, and nothing more is due. */
  finished: boolean
  troubles: Trouble[]
  memory: Memory
}

const QUEUED = /^(queuedDL|metaDL|forcedMetaDL|checkingDL|checkingResumeData|allocating|stoppedDL|pausedDL|moving|unknown)$/
const ERROR = /^(error|missingFiles)$/

/** qBittorrent's estimate for one torrent. Several share the connection and take turns, so judge those by their combined speed. */
export function secondsLeft(torrents: TorrentFact[]): number | null {
  const todo = torrents.filter((t) => t.progress < 1)
  if (!todo.length || todo.some((t) => t.state === 'stalledDL' || ERROR.test(t.state))) return null
  if (todo.length === 1) return todo[0].eta
  const speed = todo.reduce((a, t) => a + t.speed, 0)
  return speed > 0 ? todo.reduce((a, t) => a + t.left, 0) / speed : null
}

export function assess(units: Unit[], approvedAt: number, prev: Memory, now: number): Assessment {
  const memory = emptyMemory()
  const troubles = new Map<string, Trouble>()
  const add = (rule: string, since: number, detail: string) => {
    const k = `${rule} ${since} ${detail}`
    const t = troubles.get(k)
    if (t) t.count++
    else troubles.set(k, { rule, since, count: 1, detail })
  }
  const lasting = (key: string) => (memory.since[key] = prev.since[key] ?? now)

  const stages = new Set<MediaStage>()
  const torrents = new Map<string, TorrentFact>()
  const seen = new Set<string>()
  let have = 0
  let released = 0
  let watchable = 0
  let toCopy = 0
  let copying = false

  for (const u of units) {
    const out = u.released || u.hasFile || u.inJellyfin
    if (out) released++
    if (u.inJellyfin) {
      have++
      watchable++
      continue
    }
    if (u.queue || u.hasFile) memory.active[u.key] = now
    else if (prev.active[u.key]) memory.active[u.key] = prev.active[u.key]

    if (u.queue) {
      const { hash, torrent: t } = u.queue
      const id = hash ?? u.key
      // A season pack is one torrent for many episodes: count its problems once.
      const first = !seen.has(id)
      seen.add(id)
      if (t) torrents.set(t.hash, t)
      if (u.queue.importing || (t && t.progress >= 1)) {
        stages.add('transferring')
        if (!u.hasFile) toCopy++
        if (u.queue.copying) copying = true
        if (u.queue.importError && first) add('request_transfer', lasting(`transfer:${id}`), u.queue.importError)
        continue
      }
      if (t && ERROR.test(t.state)) {
        stages.add('downloading')
        if (first) add('request_download_error', lasting(`error:${id}`), t.state === 'missingFiles' ? 'qBittorrent cannot find its files' : 'qBittorrent reports an error')
        continue
      }
      stages.add(!t || QUEUED.test(t.state) ? 'queued' : 'downloading')
      if (t) {
        const before = prev.progress[t.hash]
        // Waiting its turn behind other torrents is not a lack of progress.
        const moved = !before || t.progress > before.p || t.state === 'queuedDL'
        memory.progress[t.hash] = moved ? { p: t.progress, at: now } : before
        if (first) add('request_no_progress', memory.progress[t.hash].at, `Stuck at ${Math.floor(t.progress * 100)}% in qBittorrent`)
      }
    } else if (u.hasFile) {
      stages.add('transferring')
      add('request_not_in_jellyfin', lasting(`file:${u.key}`), 'On the Synology but not in Jellyfin')
    } else if (u.released) {
      stages.add('approved')
      add('request_stalled', Math.max(approvedAt, u.releasedAt ?? 0, memory.active[u.key] ?? 0), 'Nothing suitable found to download')
    }
  }

  if (!units.length) add('request_stalled', approvedAt, 'Not in Radarr or Sonarr, so nothing is looking for it')

  const ready = watchable > 0 && watchable === released
  const stage: MediaStage = ready
    ? 'ready'
    : ((['downloading', 'transferring', 'queued', 'approved'] as const).find((s) => stages.has(s)) ?? (units.length ? 'waiting' : 'approved'))
  const active = [...torrents.values()]
  return {
    stage,
    progress: stage === 'downloading' && active.length ? active.reduce((a, t) => a + t.progress, 0) / active.length : null,
    secondsLeft: stage === 'downloading' ? secondsLeft(active) : null,
    copy: stage === 'transferring' ? { phase: !toCopy ? 'copied' : copying ? 'copying' : 'waiting', left: toCopy } : null,
    have,
    aired: released,
    total: units.length,
    ready,
    finished: ready && released === units.length,
    troubles: [...troubles.values()],
    memory,
  }
}
