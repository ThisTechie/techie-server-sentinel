// The phones that may use Sentinel without the tailnet, and their public keys (docs/spec.md §20, ADR-0011).
import fs from 'node:fs'
import { ENV } from './config.ts'
import { db } from './db.ts'
import { readKey, type PhoneKeys } from './gate.ts'
import type { RemoteView } from './types.ts'
import { errMsg, log } from './util.ts'

export interface RemotePhone extends PhoneKeys {
  name: string
  /** What answers to it are encrypted with. */
  reply_key: string
  added_at: number
  last_used_at: number | null
}

/** A phone that cannot be paired, with a message for the Operator. */
export class PairingError extends Error {}

const MAX_PHONES = 5
export const remotePhones = () => db.prepare('SELECT * FROM remote_phones ORDER BY added_at').all() as unknown as RemotePhone[]

export function remoteView(): RemoteView {
  return {
    address: ENV.gateDir ? `https://${ENV.tailnetName}/phone` : null,
    phones: remotePhones().map((p) => ({ id: p.id, name: p.name, addedAt: p.added_at, lastUsedAt: p.last_used_at })),
  }
}

/** The Gate reads the public keys from here. It cannot write to the folder. */
export function publishKeys(): void {
  if (!ENV.gateDir) return
  const file = `${ENV.gateDir}/phones.json`
  const keys: PhoneKeys[] = remotePhones().map(({ id, daily, confirmed }) => ({ id, daily, confirmed }))
  fs.writeFileSync(`${file}.new`, JSON.stringify(keys), { mode: 0o640 })
  fs.renameSync(`${file}.new`, file)
}

export function pairPhone(id: string, b: { name?: unknown; daily?: unknown; confirmed?: unknown; replyKey?: unknown }, now = Date.now()): void {
  if (!ENV.gateDir) throw new PairingError('The Gate is not set up on the Host. The README\'s "Phone without Tailscale" section says how.')
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new PairingError('Invalid phone ID')
  const name = typeof b?.name === 'string' ? b.name.trim() : ''
  if (!name || name.length > 60) throw new PairingError('Invalid phone name')
  const key = (v: unknown): string => {
    if (typeof v !== 'string' || v.length > 200) throw new PairingError('Invalid phone key')
    try {
      // Written out again, so that what is kept is only a key.
      return readKey(v).export({ format: 'der', type: 'spki' }).toString('base64')
    } catch {
      throw new PairingError('Invalid phone key')
    }
  }
  const [daily, confirmed] = [key(b.daily), key(b.confirmed)]
  if (daily === confirmed) throw new PairingError('The two phone keys must differ')
  if (typeof b.replyKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(b.replyKey)) throw new PairingError('Invalid phone key')
  const all = remotePhones()
  if (!all.some((p) => p.id === id) && all.length >= MAX_PHONES) throw new PairingError(`${MAX_PHONES} phones can be used without Tailscale. Remove one first.`)
  db.prepare('INSERT OR REPLACE INTO remote_phones (id, name, daily, confirmed, reply_key, added_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, name, daily, confirmed, b.replyKey, now)
  try {
    publishKeys()
  } catch (e) {
    db.prepare('DELETE FROM remote_phones WHERE id = ?').run(id)
    throw new PairingError(`The Gate cannot be told about this phone: ${errMsg(e)}`)
  }
}

export function unpairPhone(id: string): boolean {
  const gone = db.prepare('DELETE FROM remote_phones WHERE id = ?').run(id).changes > 0
  // Sentinel refuses the phone from now on, whatever the Gate still knows.
  try {
    if (gone) publishKeys()
  } catch (e) {
    log.error('The Gate still knows a phone that was removed:', errMsg(e))
  }
  return gone
}

/** Paired in the last 10 minutes, for the Alert that says so. */
export const justPaired = (now: number) => remotePhones().filter((p) => now - p.added_at < 600_000)
