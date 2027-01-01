// The way in from the internet: the Gate, and what Sentinel does with what it passes on.
import assert from 'node:assert/strict'
import { createDecipheriv, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-gate-test-'))
process.env.SENTINEL_DB = path.join(dir, 'db.sqlite3')
process.env.SENTINEL_DEV = '1'
process.env.SENTINEL_GATE_DIR = dir
process.env.SENTINEL_TAILNET_NAME = 'host.example.ts.net'
const { db } = await import('./db.ts')
const { evaluate, openAlerts } = await import('./alerts.ts')
const { createGate, signedText } = await import('./gate.ts')
const { maintenance } = await import('./maintenance.ts')
const { PairingError, pairPhone, remoteView, unpairPhone } = await import('./remotePhones.ts')
const { answer, startRemote } = await import('./remote.ts')
const { SERVICES, state } = await import('./services.ts')

const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\sentinel-gate-test-${process.pid}` : path.join(dir, 'sentinel.sock')
const remote = startRemote(pipe)!
await new Promise((r) => remote.once('listening', r))
const gate = createGate({ phonesFile: path.join(dir, 'phones.json'), sentinel: pipe })
await new Promise<void>((r) => gate.listen(0, '127.0.0.1', r))
const port = (gate.address() as net.AddressInfo).port
after(() => {
  for (const s of [remote, gate]) {
    s.close()
    s.closeAllConnections()
  }
})

const ID = '00000000-0000-4000-8000-000000000001'
const ID2 = '00000000-0000-4000-8000-000000000002'
const pair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const spki = (k: KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64')
const daily = pair()
const confirmed = pair()
const other = pair()
const replyKey = randomBytes(32).toString('base64')
const KEYS = { name: 'Phone', daily: spki(daily.publicKey), confirmed: spki(confirmed.publicKey), replyKey }

beforeEach(() => {
  db.exec('DELETE FROM remote_phones; DELETE FROM remote_used')
  pairPhone(ID, KEYS, Date.now() - 3_600_000)
})

type Wish = Record<string, unknown>
const nonce = () => randomBytes(16).toString('base64url')
function request(wish: Wish, o: { id?: string; strength?: 'daily' | 'confirmed'; key?: KeyObject } = {}): Buffer {
  const { id = ID, strength = 'daily' } = o
  const payload = Buffer.from(JSON.stringify({ nonce: nonce(), at: Date.now(), ...wish }))
  const signature = sign('sha256', signedText(id, strength, payload), o.key ?? (strength === 'daily' ? daily : confirmed).privateKey)
  return Buffer.concat([Buffer.from(`1 ${id} ${strength} ${signature.toString('base64url')}\n`), payload])
}
function open(sealed: string, raw: Buffer): { status: number; body: any } {
  const b = Buffer.from(sealed, 'base64')
  const d = createDecipheriv('aes-256-gcm', Buffer.from(replyKey, 'base64'), b.subarray(0, 12))
  d.setAAD(Buffer.from(`${ID} ${JSON.parse(raw.subarray(raw.indexOf(10) + 1).toString()).nonce}`))
  d.setAuthTag(b.subarray(-16))
  return JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString())
}

/** Exactly what comes back, byte for byte. */
function bytes(text: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text))
    let got = ''
    s.on('data', (d) => (got += d)).on('close', () => resolve(got)).on('error', reject)
  })
}
const post = (body: Buffer) => bytes(Buffer.concat([Buffer.from(`POST / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`), body]))
async function ask(raw: Buffer) {
  const got = await post(raw)
  assert.match(got, /^HTTP\/1\.1 200 /)
  return open(got.split('\r\n\r\n')[1], raw)
}
const REFUSED = 'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'

test('a paired phone sees what its app shows, and no more', async () => {
  const raw = request({ do: 'view' })
  const { status, body } = await ask(raw)
  assert.equal(status, 200)
  assert.deepEqual(Object.keys(body.state).sort(), ['alerts', 'app', 'backupRunning', 'generatedAt', 'groups', 'homePc', 'maintenance', 'rebootRequiredSince', 'recent', 'services', 'snoozes', 'tvApp', 'updates', 'usage', 'volumes'])
  assert.deepEqual(body.media, { pending: [] })
  assert.equal(body.state.tvApp, null, 'no TV is set up')
  assert.ok(body.state.services.length)
  assert.deepEqual(Object.keys(body.state.services[0]).sort(), ['detail', 'id', 'lastCheck', 'name', 'status', 'uptime30d'])
  assert.equal(body.state.recent.series.cpu.length, 90)
  assert.equal((await ask(request({ do: 'recent' }))).body.series.cpu.length, 90)
  assert.ok(remoteView().phones[0].lastUsedAt)
})

test('the Gate refuses anything a paired phone did not sign, always in the same words', async () => {
  const good = request({ do: 'view' })
  const line = good.indexOf(10)
  const flip = (i: number) => {
    const b = Buffer.from(good)
    b[i] ^= 1
    return b
  }
  const swap = (from: string, to: string) => Buffer.from(good.toString('latin1').replace(from, to), 'latin1')
  const hostile: Record<string, Buffer> = {
    nothing: Buffer.from('{}'),
    'no line break': good.subarray(0, line),
    'no signature': Buffer.from(`1 ${ID} daily \n{"do":"view"}`),
    'empty signature': Buffer.from(`1 ${ID} daily ${'A'.repeat(94)}\n{"do":"view"}`),
    'altered text': flip(line + 20),
    'altered signature': flip(line - 10),
    'stronger than it was signed for': swap(' daily ', ' confirmed '),
    'another phone': swap(ID, ID2),
    'another key': request({ do: 'view' }, { key: other.privateKey }),
    'the wrong one of the two keys': request({ do: 'wake' }, { strength: 'confirmed', key: daily.privateKey }),
    'another version': Buffer.concat([Buffer.from('2'), good.subarray(1)]),
    'something added': Buffer.concat([good, Buffer.from(' ')]),
    'too long': Buffer.concat([good, Buffer.alloc(4096, 32)]),
  }
  for (const [what, raw] of Object.entries(hostile)) {
    assert.equal(await post(raw), REFUSED, what)
    // And if the Gate were taken over, Sentinel would not fall for it either.
    assert.equal(await answer(raw), null, what)
  }
  for (const start of ['GET / HTTP/1.1\r\nHost: x', 'POST / HTTP/1.1\r\nHost: x', 'GET // HTTP/1.1\r\nHost: x', 'PUT /api/settings HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: op@example.com'])
    assert.equal(await bytes(`${start}\r\n\r\n`), REFUSED, start)
  assert.equal(await bytes(`POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n`), REFUSED)
  assert.equal((await ask(good)).status, 200, 'none of this used the real one up')
})

test('a request works once, also after a restart, and only for a short time', async () => {
  const raw = request({ do: 'view' })
  assert.equal((await ask(raw)).status, 200)
  assert.equal(await answer(raw), null)
  assert.ok(!(await post(raw)).startsWith('HTTP/1.1 200'))
  assert.equal((db.prepare('SELECT COUNT(*) n FROM remote_used').get() as { n: number }).n, 1, 'kept where a restart does not lose it')
  // The Gate cannot tell time from the signature, so Sentinel says it, to the phone only.
  for (const off of [-100_000, 100_000]) {
    const late = request({ do: 'maintenance', minutes: 30, at: Date.now() + off }, { strength: 'confirmed' })
    assert.match(open((await answer(late))!, late).body.error, /clock/)
  }
  // Whatever has been forgotten is by then too old.
  const ahead = request({ do: 'view', at: Date.now() + 80_000 })
  assert.ok(await answer(ahead))
  for (let t = 0; t <= 400_000; t += 20_000) {
    const again = await answer(ahead, Date.now() + t)
    assert.ok(again === null || open(again, ahead).status === 400, `${t}`)
  }
  assert.equal(maintenance(), null)
})

test('waking, Requests and Maintenance need the screen lock', async () => {
  for (const wish of [{ do: 'wake' }, { do: 'snoozeRule', rule: 'service_down', hours: 1 }, { do: 'maintenance', minutes: 30 }, { do: 'decide', request: 1, choice: '4k' }, { do: 'tvInstall', version: '3.3.0' }]) assert.equal((await ask(request(wish))).status, 403, wish.do)
  assert.equal(maintenance(), null)
  assert.equal((await ask(request({ do: 'maintenance', minutes: 30 }, { strength: 'confirmed' }))).status, 200)
  assert.ok(maintenance())
  assert.equal((await ask(request({ do: 'maintenance', minutes: 0 }, { strength: 'confirmed' }))).status, 200)
  assert.equal(maintenance(), null)
  assert.match((await ask(request({ do: 'wake' }, { strength: 'confirmed' }))).body.error, /No PC to wake/)
  const tv = await ask(request({ do: 'tvInstall', version: '3.3.0', confirmed: true }, { strength: 'confirmed' }))
  assert.deepEqual([tv.status, tv.body.error], [409, 'No TV is set up'])
  assert.match((await ask(request({ do: 'tvSkip', version: '3.3.0' }))).body.error, /no longer on offer/)
  assert.equal((await ask(request({ do: 'decide', request: 1, choice: 'deny' }, { strength: 'confirmed' }))).status, 409)
})

test('an Alert can be acknowledged and snoozed', async () => {
  const s = SERVICES[0]
  state.set(s.id, { status: 'down', detail: 'gone', lastCheck: Date.now(), downStreak: 9, downMs: 9e6, since: Date.now() })
  evaluate()
  const a = openAlerts().find((x) => x.subject_key === s.id)!
  assert.equal((await ask(request({ do: 'acknowledge', alert: a.id }))).status, 200)
  assert.ok((await ask(request({ do: 'view' }))).body.state.alerts.find((x: any) => x.id === a.id).acknowledged)
  assert.equal((await ask(request({ do: 'snooze', alert: a.id, hours: 4 }))).status, 200)
})

test('a whole rule can be snoozed with the screen lock, and any snooze ended without', async () => {
  const strong = { strength: 'confirmed' } as const
  const snoozes = async () => (await ask(request({ do: 'alerts' }))).body.snoozes.map((s: any) => [s.rule, s.subject?.key ?? ''])
  db.exec('DELETE FROM subject_snoozes')
  assert.equal((await ask(request({ do: 'snoozeRule', rule: 'service_down', hours: 13.5 }, strong))).status, 200)
  const a = openAlerts().find((x) => x.rule === 'service_down')!
  assert.equal((await ask(request({ do: 'snooze', alert: a.id, hours: 1.5 }))).status, 200)
  assert.deepEqual((await snoozes()).sort(), [['service_down', ''], ['service_down', a.subject_key]])
  assert.equal((await ask(request({ do: 'unsnooze', rule: 'service_down' }))).status, 200)
  assert.deepEqual(await snoozes(), [['service_down', a.subject_key]], 'the whole rule only')
  assert.equal((await ask(request({ do: 'unsnooze', rule: 'service_down', subject: a.subject_key }))).status, 200)
  assert.deepEqual(await snoozes(), [])
  for (const wish of [{ rule: 'nothing', hours: 1 }, { hours: 1 }, { rule: 'service_down', hours: 1e9 }]) assert.equal((await ask(request({ do: 'snoozeRule', ...wish }, strong))).status, 400)
  for (const wish of [{}, { rule: 5 }, { rule: 'service_down', subject: null }]) assert.equal((await ask(request({ do: 'unsnooze', ...wish }))).status, 400)
})

test('the other pages come through, but never which updates are missing', async () => {
  const page = async (wish: Wish) => {
    const { status, body } = await ask(request(wish))
    assert.equal(status, 200, JSON.stringify(wish))
    return body
  }
  const { services, groups } = await page({ do: 'services' })
  assert.equal(services[0].timeline.length, 48)
  assert.equal(typeof services[0].critical, 'boolean')
  assert.ok(groups.length)
  const { alerts } = await page({ do: 'alerts' })
  assert.ok(alerts[0].rule && alerts[0].subjectKey)
  assert.deepEqual(await page({ do: 'older', before: 1, id: 0 }), { alerts: [], more: false })
  assert.equal((await page({ do: 'live' })).t.length, 90)
  for (const range of ['15m', '7d', 'all']) assert.ok((await page({ do: 'metrics', range })).space, range)
  assert.ok((await page({ do: 'media' })).sources)
  for (const wish of [{ do: 'metrics' }, { do: 'metrics', range: 'toString' }, { do: 'older' }, { do: 'older', before: 'x', id: 1 }]) assert.equal((await ask(request(wish))).status, 400)
  for (const wish of [{ do: 'updates' }, { do: 'state' }, { do: 'checkUpdates' }]) assert.equal((await ask(request(wish))).status, 404)
  assert.equal((await ask(request({ do: 'decide', request: 1, choice: 'deny', reason: 'x'.repeat(301) }, { strength: 'confirmed' }))).status, 400)
})

test('odd wishes do nothing', async () => {
  const strong = { strength: 'confirmed' } as const
  for (const wish of [{ do: 'settings' }, { do: '__proto__' }, { do: 'constructor' }, { do: ['view'] }, {}]) assert.equal((await ask(request(wish, strong))).status, 404)
  for (const minutes of [1, -5, 1e9, 30.5, '30', null, undefined]) assert.equal((await ask(request({ do: 'maintenance', minutes }, strong))).status, 400)
  for (const hours of [0, 0.1, 49, '4', null, undefined]) assert.equal((await ask(request({ do: 'snooze', alert: 1, hours }))).status, 400)
  for (const alert of ['1 OR 1=1', -1, null, 999_999]) assert.equal((await ask(request({ do: 'acknowledge', alert }))).status, 404)
  for (const choice of ['toString', '8k', 4, undefined]) assert.equal((await ask(request({ do: 'decide', request: 1, choice }, strong))).status, 400)
  for (const bad of [{ nonce: 'short' }, { nonce: 5 }, { at: 'now' }, { at: null }]) assert.equal(await answer(request({ do: 'view', ...bad })), null)
  assert.equal(maintenance(), null)
})

test('only P-256 keys can be paired, two different ones, and only on a Host with a Gate', () => {
  const rsa = spki(generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey)
  const p384 = spki(generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey)
  const priv = daily.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  for (const bad of [{ daily: rsa }, { daily: p384 }, { daily: priv }, { daily: '' }, { daily: 5 }, { daily: KEYS.confirmed }, { replyKey: 'x' }, { name: '' }, { name: undefined }])
    assert.throws(() => pairPhone(ID2, { ...KEYS, ...bad }), PairingError, JSON.stringify(bad).slice(0, 40))
  assert.throws(() => pairPhone('../x', KEYS), PairingError)
  for (let i = 2; i <= 5; i++) pairPhone(ID.replace(/1$/, String(i)), KEYS)
  assert.throws(() => pairPhone(ID.replace(/1$/, '6'), KEYS), /Remove one first/)
  assert.equal(remoteView().address, 'https://host.example.ts.net/phone')
  assert.ok(!JSON.stringify(remoteView()).includes(replyKey))
})

test('the Gate is told only public keys, and a removed phone is out at once', async () => {
  const known = fs.readFileSync(path.join(dir, 'phones.json'), 'utf8')
  assert.deepEqual(Object.keys(JSON.parse(known)[0]).sort(), ['confirmed', 'daily', 'id'])
  assert.ok(unpairPhone(ID))
  assert.equal(await post(request({ do: 'view' })), REFUSED)
  // Even if the Gate held on to it.
  fs.writeFileSync(path.join(dir, 'phones.json'), known)
  assert.ok(!(await post(request({ do: 'view' }))).startsWith('HTTP/1.1 200'))
})

test('pairing a phone raises an Alert, once each time', () => {
  const now = Date.now()
  const paired = () => openAlerts().filter((a) => a.rule === 'phone_paired')
  evaluate(now)
  assert.equal(paired().length, 0)
  pairPhone(ID2, { ...KEYS, name: 'New phone' }, now)
  evaluate(now)
  evaluate(now + 5000)
  assert.deepEqual(paired().map((a) => a.subject), ['New phone'])
  // The same phone with new keys is as good as another one.
  pairPhone(ID2, { ...KEYS, name: 'New phone' }, now + 6000)
  evaluate(now + 10_000)
  assert.equal(paired().length, 1)
  assert.equal((db.prepare("SELECT COUNT(*) n FROM alerts WHERE rule = 'phone_paired'").get() as { n: number }).n, 2)
})

test('a connection that says nothing is closed', { timeout: 20_000 }, async () => {
  const started = Date.now()
  await Promise.all([bytes('POST / HT'), bytes('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nab')])
  assert.ok(Date.now() - started < 15_000)
})

test('without Sentinel the Gate says that it is unavailable', async () => {
  const alone = createGate({ phonesFile: path.join(dir, 'phones.json'), sentinel: `${pipe}-none` })
  await new Promise<void>((r) => alone.listen(0, '127.0.0.1', r))
  const status = (body: Buffer) =>
    new Promise((resolve) => http.request({ port: (alone.address() as net.AddressInfo).port, host: '127.0.0.1', method: 'POST', agent: false }, (res) => resolve(res.resume().statusCode)).end(body))
  assert.equal(await status(request({ do: 'view' })), 503)
  assert.equal(await status(Buffer.from('{}')), 404)
  alone.close()
})

test('the Gate is a single file that needs only Node', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, 'gate.js'), 'utf8')
  for (const [, from] of source.matchAll(/from '([^']+)'/g)) assert.match(from, /^node:/)
})
