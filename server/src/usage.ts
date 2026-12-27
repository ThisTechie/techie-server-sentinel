import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { ampConfigured, ampServers } from './amp.ts'
import { ENV } from './config.ts'
import type { Usage, UsageCount } from './types.ts'
import { errMsg, fetchJson, log } from './util.ts'

// Who is using the Host right now: players on AMP's game servers, and Jellyfin and Plex viewers (spec §10).

const MAX_REPLY = 1_000_000
/** The same rule as the backup service's Smart Delay. */
const PAUSED_MS = 30 * 60_000

let state: Usage = { servers: null, amp: ampConfigured(), viewers: null, checkedAt: null }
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

type Servers = NonNullable<Usage['servers']>

/** Without AMP: every Minecraft server on the usual ports. Null when one is there but could not be read and nobody else is on. */
async function minecraftServers(): Promise<Servers | null> {
  const [from, to] = ENV.minecraftPorts
  const all = await Promise.allSettled(Array.from({ length: to - from + 1 }, (_, i) => minecraftPlayers(from + i)))
  const on = all.flatMap((r) => (r.status === 'fulfilled' && r.value?.count ? [{ name: 'Minecraft', ...r.value }] : []))
  return !on.length && all.some((r) => r.status === 'rejected') ? null : on
}

/** With AMP: every game it runs. */
async function ampGames(): Promise<Servers | null> {
  const all = await ampServers()
  const on = await Promise.all(
    all.filter((s) => s.players).map(async (s) => {
      const seen = s.minecraftPort ? await minecraftPlayers(s.minecraftPort).catch(() => null) : null
      return { name: s.name, count: s.players!, names: (seen?.names ?? []).slice(0, s.players!) }
    }),
  )
  return !on.length && all.some((s) => s.players === null) ? null : on
}

async function servers(): Promise<Servers | null> {
  if (!ampConfigured()) return minecraftServers()
  try {
    const on = await ampGames()
    warnOnce('AMP', null)
    return on
  } catch (e) {
    warnOnce('AMP', e)
    // Finding someone is still certain; finding nobody is not, as other games were not checked.
    const on = await minecraftServers()
    return on?.length ? on : null
  }
}

const failing = new Set<string>()
function warnOnce(what: string, e: unknown): void {
  if (!e) return void failing.delete(what)
  if (!failing.has(what)) log.warn(`${what} could not say who is on:`, errMsg(e))
  failing.add(what)
}

async function viewers(): Promise<UsageCount | null> {
  if (!ENV.jellyfinKey) return null
  return viewersOf(await fetchJson<Session[]>(`${ENV.jellyfinUrl}/Sessions`, { headers: { Authorization: `MediaBrowser Token="${ENV.jellyfinKey}"` } }, 8000))
}

interface PlexSession {
  sessionKey?: string
  User?: { title?: string }
  Player?: { state?: string }
}

/** When each paused Plex session was first seen paused, because Plex does not say. */
let plexPaused = new Map<string, number>()

export function plexViewersOf(reply: { MediaContainer?: { Metadata?: PlexSession[] } }, now = Date.now()): UsageCount {
  if (!reply?.MediaContainer) throw new Error('unexpected reply from Plex')
  // Plex leaves the list out when nothing is playing.
  const sessions = reply.MediaContainer.Metadata ?? []
  const paused = new Map<string, number>()
  const on = sessions.filter((s) => {
    if (s.Player?.state !== 'paused') return true
    const key = s.sessionKey ?? ''
    const since = plexPaused.get(key) ?? now
    paused.set(key, since)
    return now - since <= PAUSED_MS
  })
  plexPaused = paused
  return { count: on.length, names: [...new Set(on.map((s) => s.User?.title).filter((n): n is string => !!n))] }
}

/** Undefined without a token. The token goes in a header, so that it is never part of an address in the log. */
async function plexViewers(): Promise<UsageCount | undefined> {
  if (!ENV.plexToken) return undefined
  return plexViewersOf(await fetchJson(`${ENV.plexUrl}/status/sessions`, { headers: { Accept: 'application/json', 'X-Plex-Token': ENV.plexToken } }, 8000))
}

/** Null when neither could be read. One that could not be read must not hide people on the other. */
const together = (...all: (UsageCount | null | undefined)[]) => {
  const known = all.filter((c) => !!c)
  return known.length ? known.reduce((n, c) => n + c.count, 0) : null
}

/** The backup service reads this for its Smart Delay, so it needs no AMP account of its own (ADR-0007). */
const SHARED = path.join(path.dirname(ENV.dbPath), 'usage.json')

export async function checkUsage(): Promise<void> {
  const orNull = <T>(what: string, asked: Promise<T>) =>
    asked.then(
      (v) => (warnOnce(what, null), v),
      (e) => (warnOnce(what, e), null),
    )
  const [on, watching, plex] = await Promise.all([servers(), orNull('Jellyfin', viewers()), orNull('Plex', plexViewers())])
  state = { servers: on, amp: ampConfigured(), viewers: watching, plex, checkedAt: Date.now() }
  const shared = { players: on && on.reduce((n, s) => n + s.count, 0), streams: together(watching, plex), at: state.checkedAt }
  fs.writeFileSync(`${SHARED}.tmp`, JSON.stringify(shared))
  fs.renameSync(`${SHARED}.tmp`, SHARED)
}
