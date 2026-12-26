import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { HomePcCondition } from './types.ts'

process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-homepc-test-${process.pid}.sqlite3`)
process.env.SENTINEL_HOME_PC_NAME = 'MY-PC'
process.env.SENTINEL_HOME_PC_MAC = '00:11:22:33:44:55'
const { broadcastOf, conditionIn, homePc, magicPacket, noteHomePc, startWake, WakeError } = await import('./homePc.ts')

const status = (online: boolean, self = true, state = 'Running') => ({ BackendState: state, Self: { Online: self, DNSName: 'host.x.ts.net.' }, Peer: { a: { HostName: 'other', Online: true }, b: { HostName: 'my-pc', Online: online } } })

/** A clock that only moves when the code waits. */
function fake(seen: (at: number) => HomePcCondition, fail = false) {
  const io = { t: Date.now(), sent: 0, start: Date.now(), now: () => io.t, sleep: async (ms: number) => void (io.t += ms), look: async () => seen(io.t - io.start), send: async () => { if (fail) throw new Error('no network'); io.sent++ } }
  return io
}

test('the condition comes from the named device, and only while Tailscale is connected', () => {
  assert.equal(conditionIn(status(true), 'MY-PC'), 'awake')
  assert.equal(conditionIn(status(false), 'MY-PC'), 'asleep')
  assert.equal(conditionIn(status(true, false), 'MY-PC'), 'unknown')
  assert.equal(conditionIn(status(true, true, 'Stopped'), 'MY-PC'), 'unknown')
  assert.equal(conditionIn(status(true), 'GONE'), 'unknown')
  assert.equal(conditionIn(null, 'MY-PC'), 'unknown')
  assert.equal(homePc()!.condition, 'unknown')
  noteHomePc(status(true))
  assert.equal(homePc()!.condition, 'awake')
})

test('the packet and the address it goes to', () => {
  const p = magicPacket('00:11:22:33:44:55')
  assert.equal(p.length, 102)
  assert.equal(p.toString('hex'), 'ff'.repeat(6) + '001122334455'.repeat(16))
  assert.equal(broadcastOf('192.168.1.10', '255.255.255.0'), '192.168.1.255')
  assert.equal(broadcastOf('10.1.2.3', '255.255.252.0'), '10.1.3.255')
})

test('a Wake is followed until the PC is Awake, one at a time', async () => {
  const io = fake((at) => (at > 100_000 ? 'awake' : 'asleep'))
  const { message, done } = startWake('Discord', io)
  assert.equal(message, 'Waking MY-PC…')
  assert.throws(() => startWake('the Dashboard', io), WakeError)
  assert.match(await done, /^MY-PC is awake, after 10\d s\.$/)
  assert.equal(io.sent, 3)
  assert.equal(homePc()!.wake!.result, 'awake')
})

test('a Wake gives up, and another can then start', async () => {
  const io = fake(() => 'asleep')
  assert.match(await startWake('the Dashboard', io).done, /^No sign of MY-PC after 5 minutes/)
  assert.ok(io.t - io.start >= 300_000 && io.t - io.start < 310_000)
  noteHomePc(status(false))
  assert.equal(homePc()!.wake!.result, 'no-sign')
  noteHomePc(status(true))
  assert.equal(homePc()!.wake, null, 'it started after all')
  const again = fake(() => 'asleep', true)
  assert.match(await startWake('the Dashboard', again).done, /could not be sent: no network/)
})

test('waking a PC that looks Awake sends the packets but claims nothing', async () => {
  const io = fake(() => 'awake')
  assert.match(await startWake('the Dashboard', io).done, /already looked awake/)
  assert.equal(io.sent, 3)
  assert.equal(homePc()!.wake!.result, 'sent')
})
