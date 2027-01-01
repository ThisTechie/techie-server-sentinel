// A simulated media stack for tests and for trying the Dashboard without the real apps.
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface MockTitle {
  title?: string
  name?: string
  releaseDate?: string
  firstAirDate?: string
  posterPath?: string | null
  runtime?: number
  episodeRunTime?: number[]
  externalIds?: { tvdbId: number }
  seasons?: Record<number, (string | null)[]>
}

/** Mutable state the mock serves. Tests change it between polls. */
export function mockState() {
  return {
    requests: [] as Record<string, any>[],
    titles: {} as Record<string, MockTitle>,
    users: [] as { id: number; displayName: string }[],
    movies: [] as Record<string, any>[],
    series: [] as Record<string, any>[],
    episodes: {} as Record<number, Record<string, any>[]>,
    episodeFiles: {} as Record<number, Record<string, any>[]>,
    movieQueue: [] as Record<string, any>[],
    tvQueue: [] as Record<string, any>[],
    profiles: [{ id: 1, name: 'Any' }, { id: 4, name: 'HD-1080p' }, { id: 5, name: 'Ultra-HD' }],
    runtimes: {} as Record<number, number>,
    torrents: [] as Record<string, any>[],
    jellyfinMovies: [] as number[],
    jellyfinSeries: {} as Record<number, string[]>,
    /** Apps answering 500. */
    broken: new Set<string>(),
    /** Seerr accepts the update but keeps its own quality. */
    ignoreProfile: false,
    /** What Seerr says when it refuses a change. */
    refuse: '',
    writes: [] as string[],
  }
}
export type MockState = ReturnType<typeof mockState>

export async function startMock(s: MockState): Promise<{ url(app: string): string; close(): void }> {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x')
    const [, app, ...rest] = u.pathname.split('/')
    const path = `/${rest.join('/')}`
    let body = ''
    for await (const c of req) body += c
    const send = (v: unknown, status = 200, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(v))
    }
    if (s.broken.has(app)) return send({}, 500)
    if (req.method !== 'GET' && !path.endsWith('/auth/login')) s.writes.push(`${req.method} ${u.pathname}`)
    let m: RegExpMatchArray | null
    if (app === 'seerr') {
      if (path === '/api/v1/request') return send({ pageInfo: { results: s.requests.length }, results: s.requests.slice(Number(u.searchParams.get('skip')), Number(u.searchParams.get('skip')) + 100) })
      if (path === '/api/v1/user') return send({ results: s.users })
      if ((m = path.match(/^\/api\/v1\/request\/(\d+)(?:\/(approve|decline))?$/))) {
        const r = s.requests.find((x) => x.id === Number(m![1]))
        if (!r) return send({}, 404)
        if (req.method !== 'GET' && r.status !== 1) return send({}, 409)
        if (m[2]) Object.assign(r, { status: m[2] === 'approve' ? 2 : 3, updatedAt: new Date().toISOString() })
        if (req.method === 'PUT') {
          const b = JSON.parse(body)
          // Like Seerr, null is not taken for a number or a text.
          const bad = ['serverId', 'profileId', 'rootFolder', 'languageProfileId', 'tags'].find((k) => b[k] === null)
          if (s.refuse) return send({ message: s.refuse }, 400)
          if (bad) return send({ message: `request.body.${bad} must not be null` }, 400)
          // Nor is a field left out kept.
          Object.assign(r, { serverId: b.serverId, rootFolder: b.rootFolder, tags: b.tags, languageProfileId: b.languageProfileId })
          if (!s.ignoreProfile) r.profileId = b.profileId
          if (r.type === 'tv') r.seasons = b.seasons.map((n: number) => ({ seasonNumber: n }))
        }
        return send(r)
      }
      if ((m = path.match(/^\/api\/v1\/tv\/(\d+)\/season\/(\d+)$/))) return send({ episodes: (s.titles[`tv/${m[1]}`]?.seasons?.[Number(m[2])] ?? []).map((airDate) => ({ airDate })) })
      if ((m = path.match(/^\/api\/v1\/((?:movie|tv)\/\d+)$/))) return s.titles[m[1]] ? send(s.titles[m[1]]) : send({}, 404)
    }
    if (app === 'radarr' || app === 'sonarr') {
      if (path === '/api/v3/movie') return send(s.movies)
      if (path === '/api/v3/series') return send(s.series)
      if (path === '/api/v3/series/lookup') return send([{ runtime: s.runtimes[Number(u.searchParams.get('term')!.slice(5))] ?? 0 }])
      if (path === '/api/v3/episode') return send(s.episodes[Number(u.searchParams.get('seriesId'))] ?? [])
      if (path === '/api/v3/episodefile') return send(s.episodeFiles[Number(u.searchParams.get('seriesId'))] ?? [])
      if (path === '/api/v3/qualityprofile') return send(s.profiles)
      if (path === '/api/v3/queue') return send({ records: app === 'radarr' ? s.movieQueue : s.tvQueue })
    }
    if (app === 'qbit') {
      if (path === '/api/v2/auth/login') return new URLSearchParams(body).get('password') === 'pw' ? send('Ok.', 200, { 'Set-Cookie': 'SID=1; HttpOnly' }) : send('Fails.')
      if (req.headers.cookie !== 'SID=1') return send({}, 403)
      if (path === '/api/v2/torrents/info') return send(s.torrents)
      if (path === '/api/v2/torrents/files') return send([{ size: 5 }, { size: s.torrents.find((t) => t.hash === u.searchParams.get('hash'))?.size ?? 0 }])
    }
    if (app === 'jellyfin' && path === '/System/Info/Public') return send({ Id: 'srv' })
    if (app === 'jellyfin' && path === '/Items') {
      const kind = u.searchParams.get('includeItemTypes')
      if (kind === 'Movie') return send({ Items: s.jellyfinMovies.map((id) => ({ Id: `m${id}`, ProviderIds: { Tmdb: String(id) } })) })
      if (kind === 'Series') return send({ Items: Object.keys(s.jellyfinSeries).map((id) => ({ Id: `s${id}`, ProviderIds: { Tvdb: id } })) })
      const eps = s.jellyfinSeries[Number(u.searchParams.get('parentId')!.slice(1))] ?? []
      return send({ Items: eps.map((e) => (e.includes('/') ? { Id: e, Path: e, ParentIndexNumber: 1, IndexNumber: 99 } : { Id: e, ParentIndexNumber: Number(e.split('.')[0]), IndexNumber: Number(e.split('.')[1]) })) })
    }
    send({}, 404)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return { url: (app) => `http://127.0.0.1:${port}/${app}`, close: () => (server.close(), server.closeAllConnections()) }
}
