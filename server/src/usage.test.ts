import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const closers: (() => void)[] = []
after(() => closers.forEach((c) => c()))
const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)))
const len = (n: number) => Buffer.from(n > 16383 ? [(n & 127) | 128, ((n >> 7) & 127) | 128, n >> 14] : n > 127 ? [(n & 127) | 128, n >> 7] : [n])
async function minecraft(reply: Buffer | null): Promise<number> {
  const s = net.createServer((c) => {
    c.on('error', () => {})
    c.once('data', () => {
      if (!reply) return
      c.write(reply.subarray(0, 2)) // in pieces, as a network may deliver it
      setTimeout(() => c.write(reply.subarray(2)), 20)
    })
  })
  closers.push(() => s.close())
  return listen(s)
}
const packet = (o: unknown) => {
  const text = Buffer.from(JSON.stringify(o))
  const body = Buffer.concat([Buffer.from([0]), len(text.length), text])
  return Buffer.concat([len(body.length), body])
}

const game = await minecraft(packet({ players: { online: 3, max: 20, sample: [{ name: 'Alex' }, { name: '.Steve_2' }, { name: '§aBuy ranks now!' }] }, favicon: 'x'.repeat(20_000) }))
let sessions: unknown = []
let plexReply: unknown = { MediaContainer: { size: 0 } }
const web = http.createServer((q, r) => {
  const plex = q.url === '/status/sessions' && q.headers['x-plex-token'] === 'p' && q.headers.accept === 'application/json'
  r.statusCode = plex || (q.headers.authorization === 'MediaBrowser Token="k"' && q.url === '/Sessions') ? 200 : 401
  r.end(JSON.stringify(plex ? plexReply : sessions))
})
closers.push(() => web.close())
let games: unknown[] = []
let sessionId = 0
let logins = 0
let password = 'right'
const amp = http.createServer((q, r) => {
  let text = ''
  q.on('data', (d) => (text += d))
  q.on('end', () => {
    const b = JSON.parse(text)
    if (q.url === '/API/Core/Login') {
      logins++
      return r.end(JSON.stringify(b.password === password ? { success: true, sessionID: `s${++sessionId}` } : { success: false, resultReason: 'Invalid username or password' }))
    }
    r.end(JSON.stringify(b.SESSIONID === `s${sessionId}` ? [{ AvailableInstances: games }] : { Title: 'Unauthorized Access', Message: 'no session' }))
  })
})
closers.push(() => amp.close())
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-usage-'))
closers.push(() => fs.rmSync(dir, { recursive: true, force: true }))
process.env.SENTINEL_DB = path.join(dir, 'x.sqlite3')
process.env.AMP_URL = `http://127.0.0.1:${await listen(amp)}`
process.env.AMP_USER = 'sentinel'
process.env.AMP_PASSWORD = 'right'
process.env.JELLYFIN_URL = `http://127.0.0.1:${await listen(web)}`
process.env.JELLYFIN_API_KEY = 'k'
process.env.PLEX_URL = process.env.JELLYFIN_URL
process.env.PLEX_TOKEN = 'p'
process.env.SENTINEL_MINECRAFT_PORTS = String(game)
const u = await import('./usage.ts')

test('Usage: Minecraft replies, and servers that are off or broken', async () => {
  assert.deepEqual(await u.minecraftPlayers(game), { count: 3, names: ['Alex', '.Steve_2'] })
  assert.equal(await u.minecraftPlayers(1), null)
  await assert.rejects(u.minecraftPlayers(await minecraft(null), 100), /no answer/)
  await assert.rejects(u.minecraftPlayers(await minecraft(packet({ nope: 1 }))), /no player count/)
  await assert.rejects(u.minecraftPlayers(await minecraft(Buffer.from([255, 255, 255, 255, 255, 255]))), /bad length/)
})

test('Usage: a stream paused for over 30 minutes does not count', () => {
  const now = Date.now()
  const paused = (min: number) => ({ NowPlayingItem: {}, PlayState: { IsPaused: true }, LastPausedDate: new Date(now - min * 60_000).toISOString() })
  const seen = u.viewersOf([{ UserName: 'idle' }, { UserName: 'ann', NowPlayingItem: {} }, { UserName: 'ann', NowPlayingItem: {} }, { UserName: 'bo', ...paused(5) }, { UserName: 'cy', ...paused(45) }], now)
  assert.deepEqual(seen, { count: 3, names: ['ann', 'bo'] })
})

const plexOf = (...s: object[]) => ({ MediaContainer: { size: s.length, ...(s.length ? { Metadata: s } : {}) } })

test('Usage: Plex viewers, and a pause counted from when it was first seen', () => {
  const t = Date.now()
  const min = 60_000
  const ann = { sessionKey: '1', User: { title: 'ann' }, Player: { state: 'playing' } }
  const bo = (state: string) => ({ sessionKey: '2', User: { title: 'bo' }, Player: { state } })
  assert.deepEqual(u.plexViewersOf(plexOf(), t), { count: 0, names: [] })
  assert.deepEqual(u.plexViewersOf(plexOf(ann, { ...ann, sessionKey: '3' }, bo('paused')), t), { count: 3, names: ['ann', 'bo'] })
  assert.equal(u.plexViewersOf(plexOf(bo('paused')), t + 29 * min).count, 1)
  assert.equal(u.plexViewersOf(plexOf(bo('paused')), t + 31 * min).count, 0)
  assert.equal(u.plexViewersOf(plexOf(bo('buffering')), t + 32 * min).count, 1)
  assert.equal(u.plexViewersOf(plexOf(bo('paused')), t + 33 * min).count, 1) // a new pause starts over
  assert.throws(() => u.plexViewersOf({} as never), /unexpected reply/)
})

const gameOf = (name: string, n: number | null, o = {}) => ({ FriendlyName: name, Module: 'GenericModule', Running: true, AppState: 20, Metrics: n === null ? {} : { 'Active Users': { RawValue: n, MaxValue: 16 } }, ...o })
const { ampServers } = await import('./amp.ts')
const shared = () => JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'))

test('Usage: every AMP game counts, with names for Minecraft', async () => {
  sessions = [{ UserName: 'ann', NowPlayingItem: {} }]
  plexReply = plexOf({ sessionKey: '7', User: { title: 'cy' }, Player: { state: 'playing' } })
  games = [
    { InstanceName: 'ADS01', Module: 'ADS', Running: true, Metrics: { 'Active Users': { RawValue: 9 } } },
    gameOf('Valheim', 2),
    gameOf('Craft', 3, { Module: 'Minecraft', ApplicationEndpoints: [{ Endpoint: `0.0.0.0:${game}` }] }),
    gameOf('Empty', 0),
    gameOf('Off', 5, { Running: false }),
  ]
  await u.checkUsage()
  assert.deepEqual(u.usageView().servers, [{ name: 'Valheim', count: 2, names: [] }, { name: 'Craft', count: 3, names: ['Alex', '.Steve_2'] }])
  assert.deepEqual(u.usageView().viewers, { count: 1, names: ['ann'] })
  assert.deepEqual(u.usageView().plex, { count: 1, names: ['cy'] })
  assert.deepEqual({ ...shared(), at: 0 }, { players: 5, streams: 2, at: 0 })

  games = [gameOf('Empty', 0)]
  await u.checkUsage()
  assert.deepEqual(u.usageView().servers, [])
  assert.equal(logins, 1) // the session is reused
})

test('Usage: unreadable is not the same as nobody', async () => {
  games = [gameOf('Odd', null)]
  sessions = { nonsense: true }
  await u.checkUsage()
  assert.equal(u.usageView().servers, null)
  assert.equal(u.usageView().viewers, null)
  // Someone on Plex still holds a Backup when Jellyfin cannot be read.
  assert.deepEqual({ ...shared(), at: 0 }, { players: null, streams: 1, at: 0 })
  plexReply = {}
  await u.checkUsage()
  assert.equal(u.usageView().plex, null)
  assert.deepEqual({ ...shared(), at: 0 }, { players: null, streams: null, at: 0 })
})

test('Usage: signs in again when the session ends, and does not hammer a wrong password', async () => {
  games = [gameOf('Valheim', 1)]
  sessionId++
  await u.checkUsage()
  assert.equal(u.usageView().servers?.[0].count, 1)
  assert.equal(logins, 2)
  await ampServers(Date.now() + 9 * 60_000)
  assert.equal(logins, 2)
  await ampServers(Date.now() + 11 * 60_000) // to pick up new permissions
  assert.equal(logins, 3)
  password = 'changed'
  sessionId++
  for (let i = 0; i < 3; i++) await u.checkUsage()
  assert.equal(logins, 4)
  // AMP is out of reach, but the Minecraft server still answers for itself.
  assert.deepEqual(u.usageView().servers?.map((s) => [s.name, s.count]), [['Minecraft', 3]])
})
