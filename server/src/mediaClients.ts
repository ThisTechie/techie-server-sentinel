// Clients for the media stack. Everything here only reads, except `seerrDecide` (ADR-0006).
import { ENV } from './config.ts'
import type { FileFact } from './mediaSize.ts'
import { runTimeHours } from './mediaSize.ts'
import type { MediaKind } from './types.ts'
import { fetchJson, fetchWithTimeout } from './util.ts'

const T = 15_000

// ---------- Seerr ----------

export const SEERR = { PENDING: 1, APPROVED: 2, DECLINED: 3, FAILED: 4, COMPLETED: 5 } as const

export interface SeerrRequest {
  id: number
  status: number
  type: MediaKind
  createdAt: string
  updatedAt: string
  is4k: boolean
  serverId: number | null
  profileId: number | null
  profileName?: string
  rootFolder: string | null
  languageProfileId: number | null
  tags: number[] | null
  media: { tmdbId: number; tvdbId: number | null }
  seasons?: { seasonNumber: number }[]
  requestedBy: { id: number; displayName: string }
}

export interface SeerrTitle {
  title?: string
  name?: string
  releaseDate?: string
  firstAirDate?: string
  posterPath?: string | null
  runtime?: number | null
  episodeRunTime?: number[]
  externalIds?: { tvdbId?: number | null }
}

async function seerr<R>(path: string, init: RequestInit = {}): Promise<R> {
  const r = await fetchWithTimeout(`${ENV.seerrUrl}/api/v1${path}`, { ...init, headers: { 'X-Api-Key': ENV.seerrKey, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } }, T)
  if (r.ok) return (await r.json()) as R
  // Seerr says what it did not like, which the status alone does not.
  const said = ((await r.json().catch(() => null)) as { message?: unknown } | null)?.message
  throw new Error(`HTTP ${r.status} from Seerr${typeof said === 'string' ? `: ${said.slice(0, 200)}` : ''}`)
}

export async function seerrRequests(): Promise<SeerrRequest[]> {
  const out: SeerrRequest[] = []
  for (;;) {
    const r = await seerr<{ results: SeerrRequest[]; pageInfo: { results: number } }>(`/request?take=100&skip=${out.length}&sort=added`)
    out.push(...r.results)
    if (!r.results.length || out.length >= r.pageInfo.results) return out
  }
}

export const seerrRequest = (id: number) => seerr<SeerrRequest>(`/request/${id}`)

export async function seerrRequestGone(id: number): Promise<boolean> {
  const r = await fetchWithTimeout(`${ENV.seerrUrl}/api/v1/request/${id}`, { headers: { 'X-Api-Key': ENV.seerrKey } }, T)
  return r.status === 404
}

export const seerrTitle = (kind: MediaKind, tmdbId: number) => seerr<SeerrTitle>(`/${kind}/${tmdbId}`)

export async function seerrAirDates(tmdbId: number, season: number): Promise<(string | null)[]> {
  const s = await seerr<{ episodes?: { airDate: string | null }[] }>(`/tv/${tmdbId}/season/${season}`)
  return (s.episodes ?? []).map((e) => e.airDate)
}

export async function seerrUsers(): Promise<{ id: number; name: string }[]> {
  const r = await seerr<{ results: { id: number; displayName: string }[] }>('/user?take=200&sort=displayname')
  return r.results.map((u) => ({ id: u.id, name: u.displayName }))
}

/**
 * Sentinel's only write to the media stack. Setting the quality is a full update, so it repeats
 * every field Seerr would otherwise clear, and the approval is sent only once Seerr confirms it.
 * A field that is not set is left out: Seerr sends null for it, but answers 400 when it gets null back.
 */
export async function seerrDecide(req: SeerrRequest, decision: { approve: { profileId: number } } | 'deny'): Promise<void> {
  if (decision === 'deny') {
    await seerr(`/request/${req.id}/decline`, { method: 'POST' })
    return
  }
  const { profileId } = decision.approve
  if (req.profileId !== profileId) {
    await seerr(`/request/${req.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        mediaType: req.type,
        is4k: req.is4k,
        serverId: req.serverId ?? undefined,
        profileId,
        rootFolder: req.rootFolder ?? undefined,
        languageProfileId: req.languageProfileId ?? undefined,
        tags: req.tags ?? undefined,
        seasons: req.type === 'tv' ? (req.seasons ?? []).map((s) => s.seasonNumber) : undefined,
      }),
    })
    const after = await seerrRequest(req.id)
    if (after.profileId !== profileId) throw new Error('Seerr did not accept the quality, so nothing was approved')
    if ((after.seasons?.length ?? 0) !== (req.seasons?.length ?? 0)) throw new Error('Seerr changed the seasons, so nothing was approved. Check the request in Seerr')
  }
  await seerr(`/request/${req.id}/approve`, { method: 'POST' })
}

// ---------- Radarr and Sonarr ----------

const radarr = <R>(path: string) => fetchJson<R>(`${ENV.radarrUrl}/api/v3${path}`, { headers: { 'X-Api-Key': ENV.radarrKey } }, T)
const sonarr = <R>(path: string) => fetchJson<R>(`${ENV.sonarrUrl}/api/v3${path}`, { headers: { 'X-Api-Key': ENV.sonarrKey } }, T)
const arr = <R>(kind: MediaKind, path: string) => (kind === 'movie' ? radarr<R>(path) : sonarr<R>(path))

interface ArrFile {
  id: number
  relativePath?: string
  size: number
  quality?: { quality?: { resolution?: number } }
  mediaInfo?: { runTime?: string }
}

export interface RadarrMovie {
  id: number
  tmdbId: number
  titleSlug: string
  /** Its folder, as Radarr's container sees it. */
  path?: string
  hasFile: boolean
  isAvailable: boolean
  digitalRelease?: string
  physicalRelease?: string
  movieFile?: ArrFile
}

export interface SonarrSeries {
  id: number
  tvdbId: number
  titleSlug: string
}

export interface SonarrEpisode {
  id: number
  seasonNumber: number
  episodeNumber: number
  airDateUtc?: string
  hasFile: boolean
  episodeFileId?: number
  monitored: boolean
}

export interface ArrQueueItem {
  movieId?: number
  episodeId?: number
  downloadId?: string
  status?: string
  trackedDownloadStatus?: string
  trackedDownloadState?: string
  errorMessage?: string
  statusMessages?: { title?: string; messages?: string[] }[]
}

export const radarrMovies = () => radarr<RadarrMovie[]>('/movie')
export const sonarrSeries = () => sonarr<SonarrSeries[]>('/series')
export const sonarrEpisodes = (seriesId: number) => sonarr<SonarrEpisode[]>(`/episode?seriesId=${seriesId}`)
/** File names of a show's episodes, by episode file id. */
export async function sonarrFileNames(seriesId: number): Promise<Map<number, string>> {
  const files = await sonarr<ArrFile[]>(`/episodefile?seriesId=${seriesId}`)
  return new Map(files.flatMap((f) => (f.relativePath ? [[f.id, fileName(f.relativePath)] as const] : [])))
}
export const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
export const arrQueue = async (kind: MediaKind) => (await arr<{ records: ArrQueueItem[] }>(kind, '/queue?page=1&pageSize=2000')).records
export const arrProfiles = (kind: MediaKind) => arr<{ id: number; name: string }[]>(kind, '/qualityprofile')

/** The show's typical episode length in minutes, from TheTVDB through Sonarr. */
export async function sonarrRuntime(tvdbId: number): Promise<number | null> {
  const r = await sonarr<{ runtime?: number }[]>(`/series/lookup?term=${encodeURIComponent(`tvdb:${tvdbId}`)}`)
  return r[0]?.runtime || null
}

export async function libraryFiles(kind: MediaKind): Promise<FileFact[]> {
  const fact = (f: ArrFile): FileFact => ({ kind, resolution: f.quality?.quality?.resolution ?? 0, bytes: f.size, hours: runTimeHours(f.mediaInfo?.runTime) })
  if (kind === 'movie') return (await radarrMovies()).flatMap((m) => (m.movieFile ? [fact(m.movieFile)] : []))
  const out: FileFact[] = []
  for (const s of await sonarrSeries()) out.push(...(await sonarr<ArrFile[]>(`/episodefile?seriesId=${s.id}`)).map(fact))
  return out
}

// ---------- qBittorrent ----------

export interface Torrent {
  hash: string
  name: string
  progress: number
  dlspeed: number
  upspeed: number
  eta: number
  size: number
  amount_left: number
  state: string
}

let cookie = ''
let loginBlockedUntil = 0

async function qbitLogin(): Promise<void> {
  // qBittorrent bans an address after repeated failed sign-ins, so wait after a refusal.
  if (Date.now() < loginBlockedUntil) throw new Error('sign-in refused; check QBITTORRENT_USER and QBITTORRENT_PASSWORD')
  const r = await fetchWithTimeout(
    `${ENV.qbitUrl}/api/v2/auth/login`,
    { method: 'POST', headers: { Referer: ENV.qbitUrl }, body: new URLSearchParams({ username: ENV.qbitUser, password: ENV.qbitPassword }) },
    T,
  )
  const text = await r.text()
  const set = r.headers.getSetCookie().map((c) => c.split(';')[0])
  if (!r.ok || /^Fails/.test(text) || !set.length) {
    if (r.status < 500) loginBlockedUntil = Date.now() + 10 * 60_000
    throw new Error('sign-in refused; check QBITTORRENT_USER and QBITTORRENT_PASSWORD')
  }
  cookie = set.join('; ')
}

async function qbit<R>(path: string): Promise<R> {
  const get = () => fetchWithTimeout(`${ENV.qbitUrl}/api/v2${path}`, { headers: { Cookie: cookie } }, T)
  if (!cookie) await qbitLogin()
  let r = await get()
  if (r.status === 401 || r.status === 403) {
    cookie = ''
    await qbitLogin()
    r = await get()
  }
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return (await r.json()) as R
}

export const qbitTorrents = () => qbit<Torrent[]>('/torrents/info')
/** Size of a torrent's largest file: for a movie, the movie itself. */
export const qbitLargestFile = async (hash: string) =>
  Math.max(0, ...(await qbit<{ size: number }[]>(`/torrents/files?hash=${encodeURIComponent(hash)}`)).map((f) => f.size))

// ---------- Jellyfin ----------

interface JellyfinItem {
  Id: string
  ProviderIds?: Record<string, string>
  ParentIndexNumber?: number
  IndexNumber?: number
  IndexNumberEnd?: number
  LocationType?: string
  Path?: string
}

const jellyfinItems = async (query: string) =>
  (
    await fetchJson<{ Items: JellyfinItem[] }>(
      `${ENV.jellyfinUrl}/Items?recursive=true&enableImages=false&fields=ProviderIds,Path&${query}`,
      { headers: { Authorization: `MediaBrowser Client="Sentinel", Device="Sentinel", DeviceId="sentinel", Version="1", Token="${ENV.jellyfinKey}"` } },
      30_000,
    )
  ).Items

const provider = (i: JellyfinItem, name: string) => Object.entries(i.ProviderIds ?? {}).find(([k]) => k.toLowerCase() === name)?.[1]

/** What Jellyfin can play: ids or episode numbers, and "file:" plus each file's name, to the Jellyfin item to open. */
export type Playable = Map<string, string>

export const jellyfinServerId = async () => (await fetchJson<{ Id: string }>(`${ENV.jellyfinUrl}/System/Info/Public`, {}, 10_000)).Id

/** Movies, as TMDB ids and file names. */
export async function jellyfinMovies(): Promise<Playable> {
  const items = await jellyfinItems('includeItemTypes=Movie')
  return new Map(items.flatMap((i) => [provider(i, 'tmdb') ?? [], i.Path ? `file:${fileName(i.Path)}` : []].flat().map((k) => [k, i.Id] as const)))
}

/** "tmdb:1" and "tvdb:2" to Jellyfin item ids. A show can be split over several items. */
export async function jellyfinSeries(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  for (const i of await jellyfinItems('includeItemTypes=Series'))
    for (const p of ['tmdb', 'tvdb']) {
      const v = provider(i, p)
      if (v) out.set(`${p}:${v}`, [...(out.get(`${p}:${v}`) ?? []), i.Id])
    }
  return out
}

/**
 * Episodes, as "season.episode" and file names. Jellyfin reads numbers from release names and files
 * some under the wrong season, so the file name is what shows that an episode is really there.
 */
export async function jellyfinEpisodes(seriesItemId: string): Promise<string[]> {
  const items = await jellyfinItems(`includeItemTypes=Episode&parentId=${encodeURIComponent(seriesItemId)}`)
  return items.flatMap((i) => {
    if (i.LocationType === 'Virtual') return []
    const file = i.Path ? [`file:${fileName(i.Path)}`] : []
    if (i.IndexNumber === undefined || i.ParentIndexNumber === undefined) return file
    const last = Math.max(i.IndexNumber, i.IndexNumberEnd ?? 0)
    return [...file, ...Array.from({ length: last - i.IndexNumber + 1 }, (_, n) => `${i.ParentIndexNumber}.${i.IndexNumber! + n}`)]
  })
}
