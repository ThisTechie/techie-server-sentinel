// Follows each Request from Seerr to Jellyfin (docs/spec.md §16).
import { statfs } from 'node:fs/promises'
import { ENV, RULES } from './config.ts'
import { db, getSettings, kvGet, kvSet } from './db.ts'
import {
  arrProfiles,
  arrQueue,
  fileName,
  jellyfinEpisodes,
  jellyfinMovies,
  jellyfinSeries,
  jellyfinServerId,
  type Playable,
  libraryFiles,
  qbitLargestFile,
  qbitTorrents,
  radarrMovies,
  SEERR,
  seerrAirDates,
  seerrDecide,
  seerrRequest,
  seerrRequestGone,
  seerrRequests,
  seerrTitle,
  seerrUsers,
  sonarrEpisodes,
  sonarrFileNames,
  sonarrRuntime,
  sonarrSeries,
  type ArrQueueItem,
  type SeerrRequest,
  type Torrent,
} from './mediaClients.ts'
import { ratesFrom, sizeSummary, STARTING_RATES, type Length, type Rates } from './mediaSize.ts'
import { assess, emptyMemory, type Assessment, type CopyState, type Memory, type QueueFact, type Trouble, type Unit } from './mediaStage.ts'
import { bytesWritten } from './copyProgress.ts'
import type { MediaKind, MediaProblem, MediaQuality, MediaRequester, MediaRequestView, MediaSource, MediaStage, MediaView, SizeSummary, TorrentView } from './types.ts'
import { errMsg, log } from './util.ts'

const DAY = 86_400_000

export const PROFILES: Record<MediaQuality, string> = { '1080p': 'HD-1080p', '4k': 'Ultra-HD', any: 'Any' }
export const QUALITY_LABEL: Record<MediaQuality, string> = { '1080p': '1080p', '4k': '4K', any: 'Any' }

export const STAGE_LABEL: Record<MediaStage, string> = {
  pending: 'Pending',
  approved: 'Approved',
  waiting: 'Waiting for release',
  queued: 'Queued',
  downloading: 'Downloading',
  transferring: 'Transferring',
  ready: 'Ready',
  denied: 'Denied',
  removed: 'Removed',
}

export interface MessageRef {
  channelId: string
  messageId: string
  hash: string
  at: number
}

/** Everything Sentinel keeps about one Request. */
export interface MediaRecord {
  id: number
  type: MediaKind
  tmdbId: number
  tvdbId: number | null
  seasons: number[]
  requesterId: number
  requester: string
  createdAt: number
  firstSeen: number
  seerrStatus: number
  profileName: string | null
  title: string | null
  year: string | null
  poster: string | null
  length: Length | null
  detailsAt: number
  /** Already decided when the feature was first turned on: shown on the page only. */
  backlog: boolean
  /** The Requester was linked when this was first seen, so they get messages about it. */
  messages: boolean
  approvedAt: number | null
  readyAt: number | null
  closedAt: number | null
  stage: MediaStage
  progress: number | null
  /** Missing on older records. */
  secondsLeft?: number | null
  copy?: CopyState | null
  have: number
  aired: number
  total: number
  troubles: Trouble[]
  memory: Memory
  /** Units already seen in Jellyfin. */
  watchable: string[]
  /** Where to watch it in Jellyfin: the movie or the show. Missing on older records. */
  jellyfinUrl?: string
  hashes: string[]
  arrSlug: string | null
  denyReason: string | null
  approval: MessageRef | null
  tracker: MessageRef | null
  /** Why no Tracker will be sent or edited any more. */
  trackerOff: boolean
  noticeDone: boolean
}

export const mediaConfigured = () => !!ENV.seerrKey

const records = new Map<number, MediaRecord>()
for (const r of db.prepare('SELECT json FROM media_requests').all() as { json: string }[]) {
  const rec = JSON.parse(r.json) as MediaRecord
  records.set(rec.id, rec)
}
const saved = new Map<number, string>([...records.values()].map((r) => [r.id, JSON.stringify(r)]))

export function saveRecord(r: MediaRecord): void {
  const json = JSON.stringify(r)
  if (saved.get(r.id) === json) return
  db.prepare('INSERT INTO media_requests (id, closed_at, updated_at, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET closed_at = excluded.closed_at, updated_at = excluded.updated_at, json = excluded.json').run(
    r.id,
    r.closedAt,
    Date.now(),
    json,
  )
  saved.set(r.id, json)
}

export const mediaRecords = () => [...records.values()]

const listeners = new Set<() => void>()
export function onMedia(f: () => void): void {
  listeners.add(f)
}
const changed = () => listeners.forEach((f) => f())

// ---------- sources ----------

const sources: MediaSource[] = [
  { id: 'seerr', name: 'Seerr', configured: !!ENV.seerrKey, error: null },
  { id: 'radarr', name: 'Radarr', configured: !!ENV.radarrKey, error: null },
  { id: 'sonarr', name: 'Sonarr', configured: !!ENV.sonarrKey, error: null },
  { id: 'qbittorrent', name: 'qBittorrent', configured: !!ENV.qbitPassword, error: null },
  { id: 'jellyfin', name: 'Jellyfin', configured: !!ENV.jellyfinKey, error: null },
]

/** Reads from one app. Returns null, and records why, when it cannot. */
async function read<T>(id: MediaSource['id'], f: () => Promise<T>): Promise<T | null> {
  const s = sources.find((x) => x.id === id)!
  if (!s.configured) return null
  try {
    const v = await f()
    if (s.error) log.info(`${s.name} is reachable again`)
    s.error = null
    return v
  } catch (e) {
    const msg = errMsg(e)
    if (s.error !== msg) log.warn(`Reading ${s.name} failed:`, msg)
    s.error = msg
    return null
  }
}

/** For lookups about one title, where a failure says nothing about the app as a whole. */
const attempt = <T>(f: () => Promise<T>): Promise<T | null> => f().catch(() => null)

// ---------- size ----------

let rates: Rates = kvGet<Rates>('media.rates') ?? STARTING_RATES
let profiles: Record<MediaKind, { id: number; name: string }[] | null> = { movie: null, tv: null }
let torrents: Torrent[] = []
let torrentsAt = 0
let freeBytes: number | null = null

async function refreshRates(): Promise<void> {
  if (Date.now() - (kvGet<number>('media.ratesAt') ?? 0) < DAY) return
  const movies = await read('radarr', () => libraryFiles('movie'))
  const shows = await read('sonarr', () => libraryFiles('tv'))
  if (!movies || !shows) return
  rates = ratesFrom([...movies, ...shows])
  kvSet('media.rates', rates)
  kvSet('media.ratesAt', Date.now())
}

async function refreshTorrents(maxAgeMs: number): Promise<boolean> {
  if (Date.now() - torrentsAt < maxAgeMs) return true
  const t = await read('qbittorrent', qbitTorrents)
  if (!t) return false
  torrents = t
  torrentsAt = Date.now()
  try {
    const fs = await statfs(ENV.stagingDir)
    freeBytes = fs.bavail * fs.bsize - t.reduce((a, x) => a + (x.progress < 1 ? x.amount_left : 0), 0)
  } catch (e) {
    freeBytes = null
    log.warn('Reading free space failed:', errMsg(e))
  }
  return true
}

export function sizeOf(r: MediaRecord): SizeSummary | null {
  return r.length && sizeSummary(r.length, rates, freeBytes === null ? null : freeBytes / 1e9, getSettings().media)
}

// ---------- details ----------

async function loadDetails(r: MediaRecord, now: number): Promise<void> {
  const pending = r.stage === 'pending'
  if (r.title && (!pending || now - r.detailsAt < DAY / 2)) return
  const d = await attempt(() => seerrTitle(r.type, r.tmdbId))
  if (!d) return
  r.title = d.title ?? d.name ?? null
  r.year = (d.releaseDate ?? d.firstAirDate ?? '').slice(0, 4) || null
  r.poster = d.posterPath && /^\/[\w.-]+$/.test(d.posterPath) ? d.posterPath : null
  r.tvdbId ??= d.externalIds?.tvdbId ?? null
  if (pending) {
    if (r.type === 'movie') r.length = { kind: 'movie', minutes: d.runtime || null, aired: 1, unaired: 0, seasons: 0 }
    else {
      let aired = 0
      let unaired = 0
      for (const s of r.seasons) {
        const dates = await attempt(() => seerrAirDates(r.tmdbId, s))
        if (!dates) return
        for (const x of dates) x && Date.parse(x) <= now ? aired++ : unaired++
      }
      const tvdb = r.tvdbId
      const minutes = (tvdb && ENV.sonarrKey ? await attempt(() => sonarrRuntime(tvdb)) : null) ?? (d.episodeRunTime?.[0] || null)
      r.length = { kind: 'tv', minutes, aired, unaired, seasons: r.seasons.length }
    }
  }
  r.detailsAt = now
}

// ---------- polling ----------

function newRecord(q: SeerrRequest, now: number, backlog: boolean): MediaRecord {
  const s = getSettings().media
  return {
    id: q.id,
    type: q.type,
    tmdbId: q.media.tmdbId,
    tvdbId: q.media.tvdbId,
    seasons: (q.seasons ?? []).map((x) => x.seasonNumber).sort((a, b) => a - b),
    requesterId: q.requestedBy.id,
    requester: q.requestedBy.displayName,
    createdAt: Date.parse(q.createdAt),
    firstSeen: now,
    seerrStatus: q.status,
    profileName: null,
    title: null,
    year: null,
    poster: null,
    length: null,
    detailsAt: 0,
    backlog,
    messages: !backlog && s.messages && !!s.requesters[q.requestedBy.id],
    approvedAt: null,
    readyAt: null,
    closedAt: null,
    stage: 'pending',
    progress: null,
    have: 0,
    aired: 0,
    total: 0,
    troubles: [],
    memory: emptyMemory(),
    watchable: [],
    hashes: [],
    arrSlug: null,
    denyReason: null,
    approval: null,
    tracker: null,
    trackerOff: false,
    noticeDone: false,
  }
}

/** Whether to start following a Request Sentinel has not seen, and whether it is backlog. */
export function admit(q: Pick<SeerrRequest, 'status' | 'createdAt'>, baseline: number, now: number): 'skip' | 'backlog' | 'new' {
  const created = Date.parse(q.createdAt)
  if (q.status === SEERR.PENDING) return 'new'
  if (q.status === SEERR.DECLINED || q.status === SEERR.COMPLETED) return created > baseline && now - created < 7 * DAY ? 'new' : 'skip'
  return created > baseline ? 'new' : 'backlog'
}

/** qBittorrent answers 8640000 when it cannot tell. */
const etaOf = (t: Torrent) => (t.progress < 1 && t.eta > 0 && t.eta < 8_640_000 ? t.eta : null)

function queueFact(items: ArrQueueItem[], byHash: Map<string, Torrent>): QueueFact | null {
  const q = items[0]
  if (!q) return null
  const hash = q.downloadId?.toLowerCase() ?? null
  const state = q.trackedDownloadState ?? ''
  const importing = /^import/i.test(state)
  const blocked = /^importBlocked$|^importFailed$/i.test(state) || (importing && /^(warning|error)$/i.test(q.trackedDownloadStatus ?? ''))
  const why = q.statusMessages?.flatMap((m) => m.messages ?? [])[0] ?? q.errorMessage ?? 'No reason given'
  const t = hash ? byHash.get(hash) : undefined
  return { hash, importing, copying: /^importing$/i.test(state) && !blocked, importError: blocked ? `Cannot be copied: ${why}`.slice(0, 200) : null, torrent: t ? { hash: t.hash, state: t.state, progress: t.progress, left: t.amount_left, speed: t.dlspeed, eta: etaOf(t) } : null }
}

const jellyfinCache = new Map<string, { at: number; v: unknown }>()
/** Library listings are large, so repeat them at most once a minute. */
async function jellyfinCached<T>(key: string, f: () => Promise<T>): Promise<T | null> {
  const c = jellyfinCache.get(key)
  if (c && Date.now() - c.at < 55_000) return c.v as T
  const v = await read('jellyfin', f)
  if (v !== null) jellyfinCache.set(key, { at: Date.now(), v })
  return v
}

/** What Jellyfin can play for this Request, or null if it could not be asked. */
async function inJellyfin(r: MediaRecord): Promise<Playable | null> {
  if (r.type === 'movie') {
    const movies = await jellyfinCached('movies', jellyfinMovies)
    const id = movies?.get(String(r.tmdbId))
    return movies && (id ? new Map([...movies, ['movie', id]]) : movies)
  }
  const series = await jellyfinCached('series', jellyfinSeries)
  if (!series) return null
  const ids = new Set([...(series.get(`tmdb:${r.tmdbId}`) ?? []), ...(series.get(`tvdb:${r.tvdbId}`) ?? [])])
  const out: Playable = new Map()
  for (const id of ids) {
    const eps = await jellyfinCached(`episodes:${id}`, () => jellyfinEpisodes(id))
    if (!eps) return null
    for (const e of eps) if (!out.has(e)) out.set(e, id)
  }
  return out
}

interface Library {
  movies: Awaited<ReturnType<typeof radarrMovies>> | null
  series: Awaited<ReturnType<typeof sonarrSeries>> | null
  queue: Record<MediaKind, ArrQueueItem[] | null>
  torrentsOk: boolean
}

/** The movie or episodes a Request covers, or null if an app needed to tell could not be read. */
async function unitsOf(r: MediaRecord, lib: Library, now: number): Promise<Unit[] | null> {
  const queue = lib.queue[r.type]
  if (!queue || !lib.torrentsOk) return null
  const byHash = new Map(torrents.map((t) => [t.hash.toLowerCase(), t]))
  const units: Unit[] = []
  /** Unit key to the name of its file on the Synology. */
  const names = new Map<string, string>()
  let fileNames: (() => Promise<void>) | null = null
  const add = (key: string, released: boolean, date: string | undefined, hasFile: boolean, items: ArrQueueItem[]) => {
    units.push({ key, released, releasedAt: date ? Date.parse(date) : null, hasFile, inJellyfin: r.watchable.includes(key), queue: queueFact(items, byHash) })
    for (const i of items) {
      const h = i.downloadId?.toLowerCase()
      if (h && !r.hashes.includes(h)) r.hashes.push(h)
    }
  }
  if (r.type === 'movie') {
    if (!lib.movies) return null
    const m = lib.movies.find((x) => x.tmdbId === r.tmdbId)
    if (!m) return []
    r.arrSlug = m.titleSlug
    if (m.movieFile?.relativePath) names.set('movie', fileName(m.movieFile.relativePath))
    const date = [m.digitalRelease, m.physicalRelease].filter((x) => !!x).sort()[0]
    add('movie', m.isAvailable, date && Date.parse(date) <= now ? date : undefined, m.hasFile, queue.filter((q) => q.movieId === m.id))
  } else {
    if (!lib.series) return null
    const s = lib.series.find((x) => x.tvdbId === r.tvdbId)
    if (!s) return []
    r.arrSlug = s.titleSlug
    const eps = await read('sonarr', () => sonarrEpisodes(s.id))
    if (!eps) return null
    fileNames = async () => {
      const files = await attempt(() => sonarrFileNames(s.id))
      for (const e of eps) {
        const n = files?.get(e.episodeFileId ?? 0)
        if (n) names.set(`${e.seasonNumber}.${e.episodeNumber}`, n)
      }
    }
    for (const e of eps) {
      if (!r.seasons.includes(e.seasonNumber) || !(e.monitored || e.hasFile)) continue
      add(`${e.seasonNumber}.${e.episodeNumber}`, !!e.airDateUtc && Date.parse(e.airDateUtc) <= now, e.airDateUtc, e.hasFile, queue.filter((q) => q.episodeId === e.id))
    }
  }
  if (units.some((u) => u.hasFile && !u.inJellyfin)) {
    const found = await inJellyfin(r)
    if (!found && r.seerrStatus !== SEERR.COMPLETED) return null
    await fileNames?.()
    let item: string | undefined
    for (const u of units) {
      const id = u.hasFile ? (found?.get(u.key) ?? found?.get(`file:${names.get(u.key)}`)) : undefined
      if (!id) continue
      u.inJellyfin = true
      item ??= id
    }
    if (item) {
      const server = await jellyfinCached('server', jellyfinServerId)
      r.jellyfinUrl = `${ENV.jellyfinLink}/web/#/details?id=${item}${server ? `&serverId=${server}` : ''}`
    }
    r.watchable = units.filter((u) => u.inJellyfin).map((u) => u.key)
  }
  return units
}

function applyAssessment(r: MediaRecord, a: Assessment, units: Unit[], now: number): void {
  const complete = r.seerrStatus === SEERR.COMPLETED
  if ((a.ready || complete) && !r.readyAt) r.readyAt = now
  // Once Ready it stays Ready: later episodes only change the count.
  r.stage = r.readyAt ? 'ready' : a.stage
  Object.assign(r, { progress: a.progress, secondsLeft: a.secondsLeft, copy: a.copy, have: a.have, aired: a.aired, total: a.total, troubles: a.troubles, memory: a.memory })
  if (!r.readyAt) return
  if (complete && !a.ready) r.troubles = []
  // New episodes can be announced after the last known one, so wait a while before letting go of a show.
  const last = Math.max(0, ...units.map((u) => u.releasedAt ?? 0))
  if ((a.finished || complete) && (r.type === 'movie' || now - last > 14 * DAY)) r.closedAt = now
}

let polledAt: number | null = kvGet<number>('media.polledAt')
let running: Promise<void> | null = null

export function pollMedia(): Promise<void> {
  running ??= poll().finally(() => (running = null))
  return running
}

async function poll(now = Date.now()): Promise<void> {
  if (!mediaConfigured()) return
  const list = await read('seerr', seerrRequests)
  if (!list) return
  let baseline = kvGet<number>('media.baselineAt')
  if (!baseline) kvSet('media.baselineAt', (baseline = now))

  const [movies, series, movieQueue, tvQueue, torrentsOk, movieProfiles, tvProfiles] = await Promise.all([
    read('radarr', radarrMovies),
    read('sonarr', sonarrSeries),
    read('radarr', () => arrQueue('movie')),
    read('sonarr', () => arrQueue('tv')),
    refreshTorrents(0),
    read('radarr', () => arrProfiles('movie')),
    read('sonarr', () => arrProfiles('tv')),
  ])
  profiles = { movie: movieProfiles ?? profiles.movie, tv: tvProfiles ?? profiles.tv }
  const lib: Library = { movies, series, queue: { movie: movieQueue, tv: tvQueue }, torrentsOk }

  for (const q of list) {
    let r = records.get(q.id)
    if (!r) {
      const how = admit(q, baseline, now)
      if (how === 'skip') continue
      r = newRecord(q, now, how === 'backlog')
      records.set(q.id, r)
    }
    if (r.closedAt) continue
    await follow(r, q, lib, now)
    saveRecord(r)
  }

  const listed = new Set(list.map((q) => q.id))
  for (const r of records.values()) {
    if (r.closedAt || listed.has(r.id) || !(await attempt(() => seerrRequestGone(r.id)))) continue
    r.closedAt = now
    r.troubles = []
    if (!r.readyAt) r.stage = 'removed'
    saveRecord(r)
  }
  for (const r of records.values()) {
    if (r.closedAt && now - r.closedAt > 365 * DAY) {
      records.delete(r.id)
      saved.delete(r.id)
    }
  }
  await refreshRates()
  polledAt = now
  kvSet('media.polledAt', now)
  changed()
}

async function follow(r: MediaRecord, q: SeerrRequest, lib: Library, now: number): Promise<void> {
  r.seerrStatus = q.status
  r.requester = q.requestedBy.displayName
  r.tvdbId ??= q.media.tvdbId
  if (q.seasons) r.seasons = q.seasons.map((s) => s.seasonNumber).sort((a, b) => a - b)
  if (q.profileName) r.profileName = q.profileName
  if (q.status === SEERR.PENDING) r.stage = 'pending'
  await loadDetails(r, now)
  if (q.status === SEERR.PENDING) return

  if (q.status === SEERR.DECLINED) {
    r.stage = 'denied'
    r.closedAt = now
    return
  }
  if (!r.approvedAt) {
    r.approvedAt = r.firstSeen === now ? Math.min(now, Date.parse(q.updatedAt)) : now
    r.stage = 'approved'
  }
  if (q.status === SEERR.FAILED) {
    r.stage = 'approved'
    r.memory.since.failed ??= now
    r.troubles = [{ rule: 'request_failed', since: r.memory.since.failed, count: 1, detail: `Seerr could not hand it to ${r.type === 'movie' ? 'Radarr' : 'Sonarr'}` }]
    return
  }
  const units = await unitsOf(r, lib, now)
  // An app that cannot be read leaves the Request where it was.
  if (!units) return
  applyAssessment(r, assess(units, r.approvedAt, r.memory, now), units, now)
  if (r.type === 'movie' && r.stage === 'transferring' && r.copy?.phase === 'copying') r.progress = await copyProgress(r, units[0], lib)
}

/**
 * Radarr does not report how far a copy is, so compare what it has written with the downloaded file.
 * Null if either cannot be told. Shows are counted by episode instead, as each takes only seconds.
 */
async function copyProgress(r: MediaRecord, u: Unit, lib: Library): Promise<number | null> {
  const m = lib.movies?.find((x) => x.tmdbId === r.tmdbId)
  if (!m?.path || !u.queue?.hash) return null
  const [total, written] = await Promise.all([attempt(() => qbitLargestFile(u.queue!.hash!)), bytesWritten('Radarr', m.path)])
  return total && written ? Math.min(written / total, 0.99) : null
}

// ---------- problems ----------

const ruleName = (id: string) => RULES.find((x) => x.id === id)!.name

/** Conditions that have lasted longer than their Alert Rule allows, one per rule. */
export function problemsOf(r: Pick<MediaRecord, 'troubles' | 'type' | 'aired' | 'closedAt'>, now = Date.now()): MediaProblem[] {
  if (r.closedAt) return []
  const settings = getSettings()
  const out = new Map<string, MediaProblem & { count: number }>()
  for (const t of r.troubles) {
    const wait = settings.rules.find((x) => x.id === t.rule)?.threshold ?? 0
    const unit = RULES.find((x) => x.id === t.rule)?.unit === 'min' ? 60_000 : 3_600_000
    if (now - t.since < wait * unit) continue
    const p = out.get(t.rule)
    if (p) {
      p.count += t.count
      p.since = Math.min(p.since, t.since)
    } else out.set(t.rule, { rule: t.rule, name: ruleName(t.rule), detail: t.detail, since: t.since, count: t.count })
  }
  return [...out.values()].map(({ count, ...p }) => {
    const perEpisode = r.type === 'tv' && r.aired > 0 && (p.rule === 'request_stalled' || p.rule === 'request_not_in_jellyfin')
    return { ...p, detail: perEpisode ? `${p.detail}: ${count} of ${r.aired} aired episodes` : count > 1 ? `${p.detail} (${count} downloads)` : p.detail }
  })
}

/** Current problems for one Alert Rule. Requests from before the feature was turned on raise no Alerts. */
export function mediaHits(rule: string): { subjectKey: string; subject: string; value: string }[] {
  if (!mediaConfigured()) return []
  return mediaRecords().flatMap((r) =>
    r.backlog ? [] : problemsOf(r).flatMap((p) => (p.rule === rule ? [{ subjectKey: String(r.id), subject: titleOf(r), value: p.detail }] : [])),
  )
}

// ---------- deciding (ADR-0006) ----------

export class DecisionError extends Error {}
/** The chosen quality is Too big; ask again with `confirmed`. */
export class NeedsConfirmation extends DecisionError {}

const deciding = new Set<number>()

export async function decide(id: number, choice: MediaQuality | 'deny', opts: { reason?: string; confirmed?: boolean } = {}): Promise<MediaRecord> {
  const r = records.get(id)
  if (!r) throw new DecisionError('No such Request')
  if (deciding.has(id)) throw new DecisionError('Already working on this Request')
  deciding.add(id)
  try {
    const q = await seerrRequest(id).catch((e) => {
      throw new DecisionError(`Seerr could not be read: ${errMsg(e)}`)
    })
    if (q.status !== SEERR.PENDING) {
      await settle(r)
      throw new DecisionError(`Already ${STAGE_LABEL[r.stage].toLowerCase()} in Seerr`)
    }
    if (choice === 'deny') {
      await seerrDecide(q, 'deny').catch((e) => {
        throw new DecisionError(`Seerr did not deny it: ${errMsg(e)}`)
      })
      r.denyReason = opts.reason?.trim().slice(0, 300) || null
      log.info(`Denied Request ${id}`)
    } else {
      const profile = profiles[r.type]?.find((p) => p.name === PROFILES[choice])
      if (!profile) throw new DecisionError(`${r.type === 'movie' ? 'Radarr' : 'Sonarr'} has no ${PROFILES[choice]} profile`)
      if (!opts.confirmed && sizeOf(r)?.confirm.includes(choice)) throw new NeedsConfirmation(`Too big: ${sizeOf(r)!.detail}`)
      await seerrDecide(q, { approve: { profileId: profile.id } }).catch((e) => {
        throw new DecisionError(`Not approved: ${errMsg(e)}`)
      })
      r.profileName = profile.name
      log.info(`Approved Request ${id} in ${QUALITY_LABEL[choice]}`)
    }
    saveRecord(r)
    await settle(r)
    return r
  } finally {
    deciding.delete(id)
  }
}

/** Brings one Request up to date straight after a decision; the next poll does the rest. */
async function settle(r: MediaRecord): Promise<void> {
  try {
    await running
    if (r.closedAt) return
    const q = await seerrRequest(r.id)
    await follow(r, q, { movies: null, series: null, queue: { movie: null, tv: null }, torrentsOk: false }, Date.now())
    saveRecord(r)
    changed()
  } catch (e) {
    log.warn(`Refreshing Request ${r.id} failed:`, errMsg(e))
  }
}

// ---------- views ----------

export const titleOf = (r: MediaRecord) => r.title ?? `Request ${r.id}`

export function outcomeOf(r: MediaRecord): string {
  if (r.stage === 'denied') return r.denyReason ? `Denied: ${r.denyReason}` : 'Denied'
  if (r.stage === 'removed') return 'Removed from Seerr'
  const q = (Object.keys(PROFILES) as MediaQuality[]).find((k) => PROFILES[k] === r.profileName)
  return q ? `Approved in ${q === 'any' ? 'any quality' : QUALITY_LABEL[q]}` : r.profileName ? `Approved in ${r.profileName}` : 'Approved'
}

export function linksOf(r: MediaRecord): { name: string; url: string }[] {
  const out = [{ name: 'Seerr', url: `${ENV.seerrLink}/${r.type}/${r.tmdbId}` }]
  if (r.arrSlug) out.push(r.type === 'movie' ? { name: 'Radarr', url: `${ENV.radarrLink}/movie/${r.arrSlug}` } : { name: 'Sonarr', url: `${ENV.sonarrLink}/series/${r.arrSlug}` })
  return out
}

export function mediaLinks(id: number): { name: string; url: string }[] {
  const r = records.get(id)
  return r ? linksOf(r) : []
}

export function missingProfiles(r: MediaRecord): MediaQuality[] {
  const have = profiles[r.type]
  return (Object.keys(PROFILES) as MediaQuality[]).filter((k) => !have?.some((p) => p.name === PROFILES[k]))
}

function requestView(r: MediaRecord): MediaRequestView {
  return {
    id: r.id,
    type: r.type,
    title: titleOf(r),
    year: r.year,
    poster: r.poster,
    seasons: r.seasons,
    requester: r.requester,
    createdAt: r.createdAt,
    stage: r.stage,
    stageLabel: STAGE_LABEL[r.stage],
    progress: r.progress,
    episodes: r.type === 'tv' && r.total ? { have: r.have, aired: r.aired, total: r.total } : null,
    size: r.stage === 'pending' ? sizeOf(r) : null,
    missingProfiles: missingProfiles(r),
    problems: problemsOf(r),
    links: linksOf(r),
  }
}

const TORRENT_STATE: Record<string, string> = {
  error: 'Error',
  missingFiles: 'Files missing',
  uploading: 'Seeding',
  forcedUP: 'Seeding',
  stalledUP: 'Seeding, no peers',
  queuedUP: 'Finished',
  stoppedUP: 'Finished',
  pausedUP: 'Finished',
  checkingUP: 'Checking',
  downloading: 'Downloading',
  forcedDL: 'Downloading',
  stalledDL: 'No peers',
  queuedDL: 'Queued',
  metaDL: 'Fetching details',
  forcedMetaDL: 'Fetching details',
  stoppedDL: 'Paused',
  pausedDL: 'Paused',
  checkingDL: 'Checking',
  checkingResumeData: 'Checking',
  allocating: 'Preparing',
  moving: 'Moving',
}

function torrentView(t: Torrent): TorrentView {
  const r = mediaRecords().find((x) => x.hashes.includes(t.hash.toLowerCase()))
  return {
    hash: t.hash,
    name: t.name,
    progress: t.progress,
    downBps: t.dlspeed,
    upBps: t.upspeed,
    // qBittorrent reports 8640000 for "never".
    etaSeconds: etaOf(t),
    sizeBytes: t.size,
    state: TORRENT_STATE[t.state] ?? t.state,
    bad: t.state === 'error' || t.state === 'missingFiles',
    request: r ? { id: r.id, title: titleOf(r), requester: r.requester } : null,
  }
}

export async function mediaView(): Promise<MediaView> {
  if (mediaConfigured() || sources.find((s) => s.id === 'qbittorrent')!.configured) await refreshTorrents(4000)
  const open = mediaRecords().filter((r) => !r.closedAt)
  const views = open.map(requestView).sort((a, b) => b.createdAt - a.createdAt)
  const pending = views.filter((v) => v.stage === 'pending')
  const problems = views.filter((v) => v.problems.length)
  return {
    configured: mediaConfigured(),
    polledAt,
    sources,
    freeBytes,
    pending: pending.reverse(),
    problems,
    inProgress: views.filter((v) => v.stage !== 'pending' && v.stage !== 'ready' && !v.problems.length),
    torrents: torrents.map(torrentView).sort((a, b) => Number(a.progress >= 1) - Number(b.progress >= 1) || b.downBps - a.downBps || a.name.localeCompare(b.name)),
  }
}

// ---------- Requesters ----------

const reachKey = (discordId: string) => `media.reachable.${discordId}`
export const setReachable = (discordId: string, ok: boolean) => kvSet(reachKey(discordId), ok)

export async function requestersView(): Promise<MediaRequester[]> {
  const linked = getSettings().media.requesters
  return (await seerrUsers()).map((u) => {
    const discordId = linked[u.id] ?? ''
    return { id: u.id, name: u.name, discordId, reachable: discordId ? kvGet<boolean>(reachKey(discordId)) : null }
  })
}
