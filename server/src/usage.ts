import net from 'node:net'
import { ENV } from './config.ts'
import type { Usage, UsageCount } from './types.ts'
import { errMsg, fetchJson, log } from './util.ts'

// Who is using the Host right now: Minecraft players and Jellyfin viewers (spec §10).

const MAX_REPLY = 1_000_000
/** The same rule as the backup service's Smart Delay. */
const PAUSED_MS = 30 * 60_000

let state: Usage = { players: null, viewers: null, checkedAt: null }
export const usageView = (): Usage => state

function varint(n: number): Buffer {
  const out: number[] = []
  do {
    out.push((n & 127) | (n > 127 ? 128 : 0))
    n >>>= 7
  } while (n)
  return Buffer.from(out)
}

/** The number at `at` and where it ends, or null when more bytes are needed. */
function readVarint(b: Buffer, at: number): [number, number] | null {
  let n = 0
  for (let i = 0; i < 5; i++) {
    if (at + i >= b.length) return null
    n |= (b[at + i] & 127) << (7 * i)
    if (!(b[at + i] & 128)) return [n, at + i + 1]
  }
  throw new Error('bad length')
}

/** The JSON of a server-list reply, or null when it is not complete yet. */
function parseReply(b: Buffer): string | null {
  const packet = readVarint(b, 0)
  const id = packet && readVarint(b, packet[1])
  const size = id && readVarint(b, id[1])
  if (!size) return null
  if (size[0] < 0 || size[0] > MAX_REPLY) throw new Error('reply too long')
  return b.length < size[1] + size[0] ? null : b.toString('utf8', size[1], size[1] + size[0])
}

/** Asks a Minecraft server who is on, as the game's server list does. Null when nothing listens on the port. */
export function minecraftPlayers(port: number, timeoutMs = 3000): Promise<UsageCount | null> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1')
    const timer = setTimeout(() => fail(new Error('no answer')), timeoutMs)
    let got = Buffer.alloc(0)
    const fail = (e: Error) => {
      clearTimeout(timer)
      s.destroy()
      reject(e)
    }
    s.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code !== 'ECONNREFUSED') return fail(e)
      clearTimeout(timer)
      resolve(null)
    })
    s.on('close', () => fail(new Error('closed early')))
    s.on('connect', () => {
      const host = Buffer.from('127.0.0.1')
      const hello = Buffer.concat([varint(0), varint(0), varint(host.length), host, Buffer.from([port >> 8, port & 255]), varint(1)])
      s.write(Buffer.concat([varint(hello.length), hello, Buffer.from([1, 0])]))
    })
    s.on('data', (d: Buffer) => {
      got = Buffer.concat([got, d])
      try {
        const text = parseReply(got)
        if (text === null) {
          if (got.length > MAX_REPLY + 20) throw new Error('reply too long')
          return
        }
        const p = (JSON.parse(text) as { players?: { online?: unknown; sample?: { name?: unknown }[] } }).players
        if (typeof p?.online !== 'number') throw new Error('no player count')
        // Servers may hide names or put messages here, so only real-looking names count.
        const names = (Array.isArray(p.sample) ? p.sample : []).map((x) => x?.name).filter((n): n is string => typeof n === 'string' && /^\.?\w{2,16}$/.test(n))
        clearTimeout(timer)
        resolve({ count: p.online, names: names.slice(0, p.online) })
        s.destroy()
      } catch (e) {
        fail(e as Error)
      }
    })
  })
}

interface Session {
  UserName?: string
  NowPlayingItem?: unknown
  PlayState?: { IsPaused?: boolean }
  LastPausedDate?: string
  LastActivityDate?: string
}

export function viewersOf(sessions: Session[], now = Date.now()): UsageCount {
  const on = sessions.filter((s) => {
    if (!s.NowPlayingItem) return false
    const since = s.PlayState?.IsPaused ? Date.parse(s.LastPausedDate ?? s.LastActivityDate ?? '') : NaN
    return !(now - since > PAUSED_MS)
  })
  return { count: on.length, names: [...new Set(on.map((s) => s.UserName).filter((n): n is string => !!n))] }
}

/** Adds up the servers that answered. Null when one is there but could not be read and nobody else is on. */
async function players(): Promise<UsageCount | null> {
  const [from, to] = ENV.minecraftPorts
  const all = await Promise.allSettled(Array.from({ length: to - from + 1 }, (_, i) => minecraftPlayers(from + i)))
  const sum: UsageCount = { count: 0, names: [] }
  for (const r of all)
    if (r.status === 'fulfilled' && r.value) {
      sum.count += r.value.count
      sum.names.push(...r.value.names)
    }
  return sum.count === 0 && all.some((r) => r.status === 'rejected') ? null : sum
}

async function viewers(): Promise<UsageCount | null> {
  if (!ENV.jellyfinKey) return null
  return viewersOf(await fetchJson<Session[]>(`${ENV.jellyfinUrl}/Sessions`, { headers: { Authorization: `MediaBrowser Token="${ENV.jellyfinKey}"` } }, 8000))
}

let jellyfinFailed = false
export async function checkUsage(): Promise<void> {
  const [p, v] = await Promise.all([
    players(),
    viewers().then(
      (x) => {
        jellyfinFailed = false
        return x
      },
      (e) => {
        if (!jellyfinFailed) log.warn('Jellyfin viewers could not be read:', errMsg(e))
        jellyfinFailed = true
        return null
      },
    ),
  ])
  state = { players: p, viewers: v, checkedAt: Date.now() }
}
