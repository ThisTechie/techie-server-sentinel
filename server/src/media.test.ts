import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { mockState, startMock } from './mediaMock.ts'

const s = mockState()
const mock = await startMock(s)
const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-proc-'))
after(() => {
  mock.close()
  fs.rmSync(proc, { recursive: true })
})
Object.assign(process.env, {
  SENTINEL_DB: path.join(os.tmpdir(), `sentinel-media-test-${process.pid}.sqlite3`),
  SEERR_URL: mock.url('seerr'), SEERR_API_KEY: 'k',
  RADARR_URL: mock.url('radarr'), RADARR_API_KEY: 'k',
  SONARR_URL: mock.url('sonarr'), SONARR_API_KEY: 'k',
  QBITTORRENT_URL: mock.url('qbit'), QBITTORRENT_USER: 'u', QBITTORRENT_PASSWORD: 'pw',
  JELLYFIN_URL: mock.url('jellyfin'), JELLYFIN_API_KEY: 'k',
  SENTINEL_STAGING_DIR: os.tmpdir(),
  SENTINEL_PROC_DIR: proc,
})
const { getSettings, saveSettings } = await import('./db.ts')
const { admit, decide, mediaHits, mediaRecords, mediaView, NeedsConfirmation, pollMedia, problemsOf, sizeOf } = await import('./media.ts')
const { approvalPayload, noticePayload, ranges, roughTime, syncMedia, trackerNote } = await import('./discordMedia.ts')
type Messenger = import('./discordMedia.ts').Messenger
type Payload = import('./discordMedia.ts').Payload
const { fmtGb, ratesFrom, runTimeHours, sizeSummary, STARTING_RATES } = await import('./mediaSize.ts')
const { assess, emptyMemory, secondsLeft } = await import('./mediaStage.ts')
type Unit = import('./mediaStage.ts').Unit
const { evaluate, openAlerts } = await import('./alerts.ts')

const HOUR = 3_600_000
const realNow = Date.now
let offset = 0
Date.now = () => realNow() + offset
const pass = (ms: number) => (offset += ms)
const iso = (ms = Date.now()) => new Date(ms).toISOString()

// ---------- fake Discord ----------
const sent: { to: string; text: string }[] = []
const edits: { id: string; text: string }[] = []
let refuse = false
let offline = false
const text = (p: Payload) => {
  const e = p.embeds[0].toJSON()
  return `${e.author?.name ?? ''}|${e.title}|${e.description}`
}
const discord: Messenger = {
  async toChannel(c, p) {
    if (offline) return 'retry'
    sent.push({ to: `#${c}`, text: text(p) })
    return { channelId: c, messageId: String(sent.length) }
  },
  async toUser(u, p) {
    if (offline) return 'retry'
    if (refuse) return 'refused'
    sent.push({ to: u, text: text(p) })
    return { channelId: `dm${u}`, messageId: String(sent.length) }
  },
  async edit(ref, p) {
    if (offline) return 'retry'
    edits.push({ id: ref.messageId, text: text(p) })
    return 'ok'
  },
}
const step = async (ms = 61_000) => {
  pass(ms)
  await pollMedia()
  await syncMedia(discord)
}
beforeEach(() => {
  sent.length = edits.length = s.writes.length = 0
})
const rec = (id: number) => mediaRecords().find((r) => r.id === id)!

let nextId = 1
function request(type: 'movie' | 'tv', tmdbId: number, over: Record<string, unknown> = {}) {
  const r = { id: nextId++, status: 1, type, createdAt: iso(), updatedAt: iso(), is4k: false, serverId: null, profileId: null, rootFolder: '/data/x', languageProfileId: null, tags: [7], media: { tmdbId, tvdbId: type === 'tv' ? tmdbId + 1000 : null }, requestedBy: { id: 2, displayName: 'Sam' }, ...over }
  s.requests.push(r)
  return r as Record<string, any>
}
const LINKED = '123456789012345678'

// ---------- pure parts ----------

test('size: the 16-season example, movies, and unknown lengths', () => {
  const limits = { heavyPct: 25, tooBigPct: 75 }
  const show = sizeSummary({ kind: 'tv', minutes: 45, aired: 352, unaired: 4, seasons: 16 }, STARTING_RATES, 320, limits)
  assert.equal(show.headline, '264 hours · 16 seasons · 352 episodes · about 45 min each · +4 still to air')
  assert.equal(show.detail, 'about 385 GB in 1080p, 320 GB free')
  assert.equal(show.rating, 'Too big')
  assert.equal(show.gb4k, '2.3 TB')
  assert.deepEqual(show.confirm, ['1080p', 'any', '4k'])
  const movie = sizeSummary({ kind: 'movie', minutes: 169, aired: 1, unaired: 0, seasons: 0 }, STARTING_RATES, 320, limits)
  assert.equal(movie.headline, '2 h 49 min')
  assert.equal(movie.rating, 'Light')
  assert.deepEqual([movie.gb1080, movie.gb4k, movie.confirm], ['12 GB', '31 GB', []])
  assert.equal(sizeSummary({ kind: 'tv', minutes: null, aired: 6, unaired: 0, seasons: 1 }, STARTING_RATES, 320, limits).headline, '1 season · 6 episodes · length unknown')
  assert.equal(sizeSummary({ kind: 'movie', minutes: 100, aired: 1, unaired: 0, seasons: 0 }, STARTING_RATES, -5, limits).rating, 'Too big')
  assert.equal(sizeSummary({ kind: 'movie', minutes: 100, aired: 1, unaired: 0, seasons: 0 }, STARTING_RATES, null, limits).rating, null)
  assert.equal(fmtGb(7.25), '7.3 GB')
})

test('size: averages need five files', () => {
  const f = { kind: 'movie' as const, resolution: 1080, bytes: 10e9, hours: 2 }
  assert.equal(ratesFrom(Array(4).fill(f)).movie.hd, STARTING_RATES.movie.hd)
  assert.equal(ratesFrom(Array(5).fill(f)).movie.hd, 5)
  assert.equal(runTimeHours('1:30:00'), 1.5)
  assert.equal(runTimeHours('45:00'), 0.75)
  assert.equal(runTimeHours(undefined), 0)
})

test('stages: the busiest stage wins, and a stuck season pack counts once', () => {
  const unit = (key: string, o: Partial<Unit> = {}): Unit => ({ key, released: true, releasedAt: 0, hasFile: false, inJellyfin: false, queue: null, ...o })
  const q = (state: string, progress: number, over = {}) => ({ hash: 'h', importing: false, copying: false, importError: null, torrent: { hash: 'h', state, progress, left: 0, speed: 0, eta: null }, ...over })
  const a = assess([unit('1.1', { inJellyfin: true }), unit('1.2', { hasFile: true }), unit('1.3', { queue: q('downloading', 0.4) }), unit('1.4')], 0, emptyMemory(), 1000)
  assert.deepEqual([a.stage, a.progress, a.have, a.aired], ['downloading', 0.4, 1, 4])
  assert.equal(assess([unit('m', { released: false })], 0, emptyMemory(), 0).stage, 'waiting')
  assert.equal(assess([], 0, emptyMemory(), 0).stage, 'approved')
  const pack = [unit('1.1', { queue: q('error', 0.2) }), unit('1.2', { queue: q('error', 0.2) })]
  assert.equal(assess(pack, 0, emptyMemory(), 0).troubles.find((t) => t.rule === 'request_download_error')?.count, 1)
  const queued = assess([unit('m', { queue: q('queuedDL', 0) })], 0, { ...emptyMemory(), progress: { h: { p: 0, at: 0 } } }, 99)
  assert.equal(queued.memory.progress.h.at, 99, 'waiting its turn is not a lack of progress')
  assert.equal(assess([unit('1.1', { inJellyfin: true }), unit('1.2', { released: false })], 0, emptyMemory(), 0).finished, false)
})

test('season ranges', () => assert.equal(ranges([1, 2, 3, 5]), '1–3, 5'))

test('which unseen Requests are followed', () => {
  const now = 100 * 24 * HOUR
  const at = (ms: number) => new Date(ms).toISOString()
  assert.equal(admit({ status: 2, createdAt: at(1) }, now - 1000, now), 'backlog')
  assert.equal(admit({ status: 1, createdAt: at(1) }, now - 1000, now), 'new')
  assert.equal(admit({ status: 5, createdAt: at(1) }, now - 1000, now), 'skip')
  assert.equal(admit({ status: 5, createdAt: at(now - 10) }, now - 1000, now), 'new')
})

// ---------- whole journeys ----------

test('backlog: on the page, but no Alerts or messages', async () => {
  const settings = structuredClone(getSettings())
  settings.discord.requestsChannelId = '1'
  settings.discord.operatorUserId = '9'
  settings.media.requesters = { 2: LINKED }
  saveSettings(settings)
  s.titles['movie/10'] = { title: 'Old Movie', releaseDate: '2020-01-01', runtime: 100 }
  s.movies.push({ id: 1, tmdbId: 10, titleSlug: '10', hasFile: false, isAvailable: true })
  request('movie', 10, { status: 2, createdAt: iso(Date.now() - 1000 * HOUR), updatedAt: iso(Date.now() - 1000 * HOUR) })
  await step()
  assert.equal(rec(1).backlog, true)
  assert.equal((await mediaView()).problems[0].problems[0].rule, 'request_stalled')
  assert.deepEqual(mediaHits('request_stalled'), [])
  assert.equal(sent.length, 0)
})

test('movie: from request to Ready Notice', async () => {
  s.titles['movie/20'] = { title: 'New *Movie*', releaseDate: '2025-01-01', runtime: 120, posterPath: '/p.jpg' }
  const q = request('movie', 20)
  await step()
  const id = q.id as number
  assert.deepEqual(sent.map((x) => x.to), ['#1', LINKED])
  assert.match(sent[0].text, /2 h 0 min/)
  assert.match(sent[1].text, /\*\*Pending\*\*/)

  await decide(id, '1080p')
  assert.deepEqual(s.writes, [`PUT /seerr/api/v1/request/${id}`, `POST /seerr/api/v1/request/${id}/approve`])
  assert.deepEqual([q.status, q.profileId, q.rootFolder, q.tags], [2, 4, '/data/x', [7]])
  await syncMedia(discord)
  assert.match(edits.find((e) => e.id === '1')!.text, /Approved in 1080p/)
  assert.match(edits.find((e) => e.id === '2')!.text, /\*\*Approved\*\*\nLooking for a copy/)
  assert.equal(approvalPayload(rec(id), false).components.length, 0)
  await assert.rejects(decide(id, '4k'), /Already approved/)

  s.movies.push({ id: 2, tmdbId: 20, titleSlug: '20', hasFile: false, isAvailable: true })
  s.movieQueue.push({ movieId: 2, downloadId: 'ABC', trackedDownloadState: 'downloading' })
  s.torrents.push({ hash: 'abc', name: 'New.Movie', state: 'queuedDL', progress: 0, dlspeed: 0, upspeed: 0, eta: 8640000, size: 10, amount_left: 10 })
  await step()
  assert.equal(rec(id).stage, 'queued')
  Object.assign(s.torrents[0], { state: 'downloading', progress: 0.43, eta: 90 })
  await step()
  assert.match(edits.at(-1)!.text, /Downloading · 43%\*\*\nDownload time left: about 2 min\./)
  const view = await mediaView()
  assert.deepEqual([view.torrents[0].request?.title, view.torrents[0].etaSeconds], ['New *Movie*', 90])

  edits.length = 0
  s.torrents[0].progress = 0.44
  await step(10_000)
  assert.equal(edits.length, 0, 'progress alone is sent at most once a minute')

  s.torrents[0].progress = 1
  s.movieQueue[0].trackedDownloadState = 'importPending'
  await step()
  assert.equal(rec(id).stage, 'transferring')
  assert.match(edits.at(-1)!.text, /\*\*Transferring\*\*\nDownloaded\. Waiting to be copied/)
  s.movies[1].path = '/data/movies/New Movie (2026)'
  s.movieQueue[0].trackedDownloadState = 'importing'
  await step(10_000)
  assert.match(edits.at(-1)!.text, /\*\*Transferring\*\*\nDownloaded\. Now being copied to the library\./, 'a change of phase is sent at once; no file yet, so no figure')
  fs.mkdirSync(path.join(proc, '42/fd'), { recursive: true })
  fs.mkdirSync(path.join(proc, '42/fdinfo'))
  fs.writeFileSync(path.join(proc, '42/comm'), 'Radarr\n')
  fs.writeFileSync(path.join(proc, 'meminfo'), 'Dirty: 1 kB\nWriteback: 2 kB\nWritebackTmp: 9 kB\n')
  s.torrents[0].size = 10_000
  for (const [fd, file, pos] of [['7', '/data/downloads/New.Movie.mkv', 9999], ['8', '/data/movies/New Movie (2026)/New.Movie.mkv', 4300 + 3072], ['9', '/data/movies/New Movie (2026) Extra/x.mkv', 9999]] as const) {
    fs.symlinkSync(file, path.join(proc, '42/fd', fd))
    fs.writeFileSync(path.join(proc, '42/fdinfo', fd), `pos:\t${pos}\nflags:\t0100002\n`)
  }
  await step(61_000)
  assert.match(edits.at(-1)!.text, /Transferring · 43%/)
  s.movieQueue.length = s.torrents.length = 0
  s.movies[1].hasFile = true
  await step()
  assert.equal(rec(id).stage, 'transferring', 'copied is not yet watchable')
  assert.match(edits.at(-1)!.text, /\*\*Transferring\*\*\nCopied to the library\. Jellyfin is adding it now\./)
  sent.length = 0
  s.jellyfinMovies.push(20)
  await step()
  assert.equal(rec(id).stage, 'ready')
  assert.ok(rec(id).closedAt)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /Ready to watch/)
  assert.match(watchUrl(id)!, /\/jellyfin\/web\/#\/details\?id=m20&serverId=srv$/)
  await step()
  await step()
  assert.equal(sent.length, 1, 'the Ready Notice is sent once')
})

const watchUrl = (id: number) => (noticePayload(rec(id)).components[0].components[0].toJSON() as { url?: string }).url

test('show: Ready when every aired episode is in Jellyfin, then follows quietly', async () => {
  const past = iso(Date.now() - 48 * HOUR)
  const future = iso(Date.now() + 100 * HOUR)
  s.titles['tv/30'] = { name: 'A Show', firstAirDate: '2026-01-01', seasons: { 2: [past, past, future] } }
  s.runtimes[1030] = 60
  const q = request('tv', 30, { seasons: [{ seasonNumber: 2 }] })
  await step()
  assert.match(sizeOf(rec(q.id))!.headline, /^2 hours · 1 season · 2 episodes · about 60 min each · \+1 still to air/)
  await decide(q.id, 'any')
  assert.deepEqual(q.seasons, [{ seasonNumber: 2 }])
  s.series.push({ id: 5, tvdbId: 1030, titleSlug: 'a-show' })
  s.episodes[5] = [1, 2, 3].map((n) => ({ id: 50 + n, seasonNumber: 2, episodeNumber: n, airDateUtc: n < 3 ? past : future, hasFile: n === 1, monitored: true }))
  s.episodes[5].push({ id: 99, seasonNumber: 1, episodeNumber: 1, airDateUtc: past, hasFile: false, monitored: false })
  s.jellyfinSeries[1030] = ['2.1']
  await step()
  assert.deepEqual([rec(q.id).stage, rec(q.id).have, rec(q.id).total], ['approved', 1, 3])
  s.episodes[5][1].hasFile = true
  s.jellyfinSeries[1030].push('2.2')
  sent.length = 0
  await step()
  assert.equal(rec(q.id).stage, 'ready')
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /Season 2 is now in Jellyfin.*\n2 of 3 episodes/)
  assert.match(watchUrl(q.id)!, /id=s1030&/, 'a show opens at the show')
  assert.deepEqual(noticePayload({ ...rec(q.id), jellyfinUrl: undefined }).components, [])
  assert.equal(rec(q.id).closedAt, null)
  sent.length = edits.length = 0
  await step(101 * HOUR)
  assert.equal(rec(q.id).stage, 'ready')
  s.episodes[5][2].hasFile = true
  s.jellyfinSeries[1030].push('2.3')
  await step()
  assert.equal(rec(q.id).have, 3)
  assert.equal(sent.length, 0, 'later episodes only edit the Tracker')
  assert.match(edits.at(-1)!.text, /You can watch it in Jellyfin now/)
  await step(15 * 24 * HOUR)
  assert.ok(rec(q.id).closedAt)
})

test('problems: Stalled, Blocked and Failed raise and resolve Alerts, without telling the Requester why', async () => {
  s.titles['movie/40'] = { title: 'Rare', releaseDate: '2025-01-01', runtime: 90 }
  const q = request('movie', 40)
  await step()
  await decide(q.id, '4k', { confirmed: true }) // free space differs between machines
  s.movies.push({ id: 4, tmdbId: 40, titleSlug: '40', hasFile: false, isAvailable: true })
  await step()
  await step(5 * HOUR)
  assert.deepEqual(mediaHits('request_stalled'), [])
  await step(HOUR)
  assert.equal(mediaHits('request_stalled').length, 1)
  evaluate()
  assert.deepEqual(openAlerts().filter((a) => a.rule.startsWith('request_')).map((a) => [a.rule, a.subject]), [['request_stalled', 'Rare']])
  assert.equal(trackerNote(rec(q.id)), 'Still looking for a copy.')

  s.movieQueue.push({ movieId: 4, downloadId: 'DEF', trackedDownloadState: 'downloading' })
  s.torrents.push({ hash: 'def', name: 'Rare', state: 'stalledDL', progress: 0.1, dlspeed: 0, upspeed: 0, eta: 8640000, size: 10, amount_left: 9 })
  await step()
  evaluate()
  assert.equal(openAlerts().filter((a) => a.rule === 'request_stalled').length, 0)
  await step(13 * HOUR)
  assert.equal(mediaHits('request_no_progress')[0].value, 'Stuck at 10% in qBittorrent')
  assert.equal(trackerNote(rec(q.id)), 'This is taking longer than usual.')

  // qBittorrent going away must not change anything.
  s.broken.add('qbit')
  await step(HOUR)
  assert.equal(rec(q.id).stage, 'downloading')
  s.broken.clear()

  Object.assign(s.movieQueue[0], { trackedDownloadState: 'importBlocked', trackedDownloadStatus: 'warning', statusMessages: [{ messages: ['Path does not exist'] }] })
  s.torrents[0].progress = 1
  await step()
  await step(31 * 60_000)
  assert.equal(mediaHits('request_transfer')[0].value, 'Cannot be copied: Path does not exist')
  s.movieQueue.length = s.torrents.length = 0
  s.movies.at(-1)!.hasFile = true
  await step()
  await step(2 * HOUR)
  assert.equal(problemsOf(rec(q.id))[0].rule, 'request_not_in_jellyfin')

  const f = request('movie', 40, { status: 4 })
  await step()
  assert.equal(mediaHits('request_failed').length, 1)
  assert.equal(trackerNote(rec(f.id)), 'This one is delayed.')
})

test('deciding: a Request with nothing set but its title is approved, and Seerr\'s reason for a refusal is passed on', async () => {
  s.titles['movie/45'] = { title: 'Plain', releaseDate: '2025-01-01', runtime: 90 }
  const q = request('movie', 45, { rootFolder: null, tags: null })
  await step()
  q.profileId = 1
  s.refuse = 'request.body.x must be a number'
  await assert.rejects(decide(q.id, '4k', { confirmed: true }), /Not approved: HTTP 400 from Seerr: request\.body\.x must be a number/)
  assert.equal(q.status, 1)
  s.refuse = ''
  await decide(q.id, '4k', { confirmed: true })
  assert.equal(q.status, 2)
  await syncMedia(discord)
})

test('deciding: Too big asks first, a refused quality is not approved, and Deny keeps the reason', async () => {
  s.titles['tv/50'] = { name: 'Endless', firstAirDate: '1990-01-01', seasons: { 1: Array(400).fill('1990-01-01') } }
  s.runtimes[1050] = 100_000
  const q = request('tv', 50, { seasons: [{ seasonNumber: 1 }] })
  await step()
  await assert.rejects(decide(q.id, 'any'), NeedsConfirmation)
  assert.deepEqual(s.writes, [])
  s.ignoreProfile = true
  await assert.rejects(decide(q.id, '4k', { confirmed: true }), /did not accept the quality/)
  assert.equal(q.status, 1)
  s.ignoreProfile = false
  await decide(q.id, 'deny', { reason: ' Try seasons 1 to 3 ' })
  await syncMedia(discord)
  assert.equal(q.status, 3)
  assert.match(edits.at(-1)!.text, /\*\*Denied\*\*\nTry seasons 1 to 3/)
})

test('Discord: closed DMs are not retried, an outage is, and deleted Requests end as Removed', async () => {
  s.titles['movie/60'] = { title: 'Shy', releaseDate: '2025-01-01', runtime: 90 }
  refuse = true
  const a = request('movie', 60)
  await step()
  assert.equal(rec(a.id).trackerOff, true)
  refuse = false
  sent.length = 0
  await step()
  assert.equal(sent.length, 0)

  offline = true
  const b = request('movie', 60)
  await step()
  assert.equal(rec(b.id).tracker, null)
  offline = false
  await step()
  assert.equal(sent.length, 2)
  s.requests.splice(s.requests.indexOf(b), 1)
  await step()
  assert.equal(rec(b.id).stage, 'removed')
  assert.match(edits.at(-1)!.text, /\*\*Removed\*\*/)
})

test('an episode Jellyfin filed under the wrong season still counts, and a title missing from Sonarr is Stalled', async () => {
  const past = iso(Date.now() - 48 * HOUR)
  s.titles['tv/70'] = { name: 'Misfiled', firstAirDate: '2026-01-01', seasons: { 4: [past] } }
  const q = request('tv', 70, { status: 2, seasons: [{ seasonNumber: 4 }] })
  await step()
  assert.equal(rec(q.id).stage, 'approved')
  await step(7 * HOUR)
  assert.match(mediaHits('request_stalled').find((h) => h.subject === 'Misfiled')!.value, /^Not in Radarr or Sonarr, so nothing is looking for it$/)
  s.series.push({ id: 7, tvdbId: 1070, titleSlug: 'misfiled' })
  s.episodes[7] = [{ id: 71, seasonNumber: 4, episodeNumber: 5, airDateUtc: past, hasFile: true, episodeFileId: 700, monitored: true }]
  s.episodeFiles[7] = [{ id: 700, size: 1, relativePath: '[Group] Misfiled - 05.mkv' }]
  s.jellyfinSeries[1070] = ['/mnt/other/Misfiled/[Group] Another - 05.mkv']
  await step()
  assert.equal(rec(q.id).stage, 'transferring')
  s.jellyfinSeries[1070] = ['/mnt/other/Misfiled/[Group] Misfiled - 05.mkv']
  await step()
  assert.equal(rec(q.id).stage, 'ready')
})

test('people who are not linked get nothing, and linking starts with the next Request', async () => {
  const set = (id: string | null) => {
    const n = structuredClone(getSettings())
    n.media.requesters = id ? { 3: id } : {}
    saveSettings(n)
  }
  set(null)
  const by = { requestedBy: { id: 3, displayName: 'Alex' } }
  request('movie', 60, by)
  await step()
  assert.deepEqual(sent.map((x) => x.to), ['#1'])
  set(LINKED)
  await step()
  assert.equal(sent.length, 1)
  request('movie', 60, by)
  await step()
  assert.equal(sent.filter((x) => x.to === LINKED).length, 1)
})

test('download time left: one torrent, several, and when it cannot be told', () => {
  const t = (o: object) => ({ hash: 'x', state: 'downloading', progress: 0.5, left: 600, speed: 1, eta: 700 as number | null, ...o })
  assert.equal(secondsLeft([t({})]), 700)
  assert.equal(secondsLeft([t({ eta: null })]), null)
  assert.equal(secondsLeft([t({ speed: 2 }), t({ state: 'queuedDL', speed: 0, eta: null }), t({ progress: 1, left: 0, eta: null })]), 600, 'waiting torrents count, finished ones do not')
  assert.equal(secondsLeft([t({}), t({ state: 'stalledDL', speed: 0, eta: null })]), null)
  assert.equal(secondsLeft([t({ speed: 0 }), t({ speed: 0 })]), null)
  assert.equal(secondsLeft([]), null)
  const m = 60
  assert.deepEqual([30, 90, 23 * m, 57 * m, 58 * m, 95 * m, 150 * m, 23.9 * 60 * m, 50 * 60 * m].map(roughTime),
    ['less than a minute', 'about 2 min', 'about 25 min', 'about 55 min', 'about 1 hour', 'about 1½ hours', 'about 2½ hours', 'about 1 day', 'about 2 days'])
})

test('copying a show counts the episodes left', () => {
  const u = (n: number, hasFile: boolean): Unit => ({ key: `1.${n}`, released: true, releasedAt: 0, hasFile, inJellyfin: false, queue: { hash: 'h', importing: true, copying: true, importError: null, torrent: null } })
  const at = (units: Unit[]) => assess(units, 0, emptyMemory(), 1).copy
  assert.deepEqual(at([u(1, true), u(2, false), u(3, false)]), { phase: 'copying', left: 2 })
  assert.deepEqual(at([u(1, true), u(2, true)]), { phase: 'copied', left: 0 })
})
