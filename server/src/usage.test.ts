import assert from 'node:assert/strict'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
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
const web = http.createServer((q, r) => {
  r.statusCode = q.headers.authorization === 'MediaBrowser Token="k"' && q.url === '/Sessions' ? 200 : 401
  r.end(JSON.stringify(sessions))
})
closers.push(() => web.close())
process.env.JELLYFIN_URL = `http://127.0.0.1:${await listen(web)}`
process.env.JELLYFIN_API_KEY = 'k'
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

test('Usage: both together, and unreadable is not the same as nobody', async () => {
  sessions = [{ UserName: 'ann', NowPlayingItem: {} }]
  await u.checkUsage()
  assert.equal(u.usageView().players?.count, 3)
  assert.deepEqual(u.usageView().viewers, { count: 1, names: ['ann'] })
  sessions = { nonsense: true }
  await u.checkUsage()
  assert.equal(u.usageView().viewers, null)
  assert.equal(u.usageView().players?.count, 3)
})
