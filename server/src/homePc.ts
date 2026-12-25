// The Home PC: whether it is Awake, and Waking it (docs/spec.md §18, ADR-0009). It is not a Watched
// Service, because being off is normal. What Tailscale reports is read by the Service Check that
// already runs, so knowing its condition costs nothing extra.
import dgram from 'node:dgram'
import os from 'node:os'
import { ENV } from './config.ts'
import { getSettings } from './db.ts'
import type { HomePc, HomePcCondition, HomePcWake } from './types.ts'
import { errMsg, log, run, sleep } from './util.ts'

/** Starting from shutdown took 125 s when measured. */
const LIMIT_MS = 5 * 60_000
const LOOK_EVERY_MS = 5000
const PACKETS = 3

export interface TailscaleStatus {
  BackendState: string
  Self: { Online: boolean; DNSName: string }
  Peer?: Record<string, { HostName: string; Online: boolean }> | null
}

export class WakeError extends Error {}

const configured = () => !!(ENV.homePcName && ENV.homePcMac)
let condition: HomePcCondition = 'unknown'
let checkedAt = 0
let wake: HomePcWake | null = null

const listeners = new Set<() => void>()
/** Called when the condition or a Wake changes. */
export function onHomePc(f: () => void): void {
  listeners.add(f)
}
const changed = () => listeners.forEach((f) => f())

export function conditionIn(d: TailscaleStatus | null, name: string): HomePcCondition {
  // Without the coordination server, what it last said about other devices proves nothing.
  if (d?.BackendState !== 'Running' || !d.Self.Online) return 'unknown'
  const peers = Object.values(d.Peer ?? {}).filter((p) => p.HostName.toLowerCase() === name.toLowerCase())
  if (!peers.length) return 'unknown'
  return peers.some((p) => p.Online) ? 'awake' : 'asleep'
}

/** Takes in `tailscale status`, or null when it could not be read. */
export function noteHomePc(d: TailscaleStatus | null): HomePcCondition {
  const before = currentCondition()
  condition = conditionIn(d, ENV.homePcName)
  checkedAt = Date.now()
  if (configured() && condition !== before) changed()
  return condition
}

/** Unknown once the checks have stopped arriving. */
function currentCondition(): HomePcCondition {
  return Date.now() - checkedAt > getSettings().intervals.serviceSeconds * 3000 ? 'unknown' : condition
}

/** Null when no Home PC is set up. */
export function homePc(): HomePc | null {
  if (!configured()) return null
  // A result is shown for a while; one that needs attention for longer.
  const keep = wake?.result === 'awake' || wake?.result === 'sent' ? 60_000 : 10 * 60_000
  const now = currentCondition()
  // A slow start can finish after Sentinel gave up.
  const outdated = wake?.result === 'no-sign' && now === 'awake'
  const shown = wake && !outdated && (!wake.endedAt || Date.now() - wake.endedAt < keep) ? wake : null
  return { name: ENV.homePcName, condition: now, wake: shown }
}

// ---------- Waking ----------

export function magicPacket(mac: string): Buffer {
  const address = Buffer.from(mac.replace(/[:-]/g, ''), 'hex')
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array<Buffer>(16).fill(address)])
}

export function broadcastOf(address: string, netmask: string): string {
  const mask = netmask.split('.').map(Number)
  return address.split('.').map((n, i) => Number(n) | (~mask[i] & 255)).join('.')
}

async function sendPacket(): Promise<void> {
  const lan = os.networkInterfaces()[ENV.lanInterface]?.find((a) => a.family === 'IPv4')
  if (!lan) throw new Error(`${ENV.lanInterface} has no IPv4 address`)
  const socket = dgram.createSocket('udp4')
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      // Bound to the home network's address, so that it cannot leave through Tailscale or Docker.
      socket.bind(0, lan.address, () => {
        socket.setBroadcast(true)
        socket.send(magicPacket(ENV.homePcMac), 9, broadcastOf(lan.address, lan.netmask), (e) => (e ? reject(e) : resolve()))
      })
    })
  } finally {
    socket.close()
  }
}

async function look(): Promise<HomePcCondition> {
  const r = await run('tailscale', ['status', '--json'], 5000)
  try {
    return noteHomePc(r.code === 0 ? (JSON.parse(r.stdout) as TailscaleStatus) : null)
  } catch {
    return noteHomePc(null)
  }
}

export interface WakeIo {
  send(): Promise<void>
  look(): Promise<HomePcCondition>
  sleep(ms: number): Promise<unknown>
  now(): number
}
const REAL: WakeIo = { send: sendPacket, look, sleep, now: Date.now }

/** One at a time, wherever it is started. `done` gives the message to show at the end. */
export function startWake(from: 'Dashboard' | 'Discord', io: WakeIo = REAL): { message: string; done: Promise<string> } {
  const name = ENV.homePcName
  if (!configured()) throw new WakeError('No PC to wake is set up')
  if (wake && !wake.endedAt) throw new WakeError(`${name} is already being woken`)
  const w: HomePcWake = { startedAt: io.now(), endedAt: null, result: null, message: `Waking ${name}…` }
  wake = w
  log.info(`Wake of the Home PC started from ${from === 'Discord' ? 'Discord' : 'the Dashboard'}`)
  changed()
  const seconds = () => Math.round((io.now() - w.startedAt) / 1000)
  const end = (result: NonNullable<HomePcWake['result']>, message: string) => {
    Object.assign(w, { result, message, endedAt: io.now() })
    log.info(`Wake of the Home PC ended after ${seconds()} s: ${message}`)
    changed()
    return message
  }
  const attempt = async () => {
    try {
      const before = await io.look()
      for (let i = 0; i < PACKETS; i++) {
        if (i) await io.sleep(1000)
        await io.send()
      }
      if (before === 'awake') return end('sent', `Sent. ${name} already looked awake, so Sentinel can't tell whether this did anything.`)
      while (io.now() - w.startedAt < LIMIT_MS) {
        if ((await io.look()) === 'awake') return end('awake', `${name} is awake, after ${seconds()} s.`)
        await io.sleep(LOOK_EVERY_MS)
      }
      return end('no-sign', `No sign of ${name} after ${LIMIT_MS / 60_000} minutes. It may still be starting, or Wake on LAN may not have worked.`)
    } catch (e) {
      return end('failed', `The wake packet could not be sent: ${errMsg(e)}`)
    }
  }
  return { message: w.message, done: attempt() }
}
