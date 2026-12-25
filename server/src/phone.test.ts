import assert from 'node:assert/strict'
import { createDecipheriv, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, test } from 'node:test'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-phone-test-'))
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
const ACCOUNT = { project_id: 'demo', client_email: 'sentinel@demo.example', private_key: privateKey }
const CLIENT = { project_info: { project_id: 'demo', project_number: '42' }, client: [{ client_info: { mobilesdk_app_id: '1:42:android:ab' }, api_key: [{ current_key: 'public-key' }] }] }
process.env.SENTINEL_FCM_SERVICE_ACCOUNT = path.join(dir, 'account.json')
process.env.SENTINEL_FCM_CLIENT = path.join(dir, 'client.json')
fs.writeFileSync(process.env.SENTINEL_FCM_SERVICE_ACCOUNT, JSON.stringify(ACCOUNT))
fs.writeFileSync(process.env.SENTINEL_FCM_CLIENT, JSON.stringify(CLIENT))
process.env.SENTINEL_DB = path.join(dir, 'db.sqlite3')
process.env.SENTINEL_DEV = '1'
process.env.SENTINEL_PORT = '0'

const { db, saveSettings } = await import('./db.ts')
const { DEFAULT_SETTINGS } = await import('./config.ts')
const { acknowledge, evaluate, onAlertEvent, openAlerts } = await import('./alerts.ts')
const { SERVICES, state } = await import('./services.ts')
const { endMaintenance, maintenance, startMaintenance } = await import('./maintenance.ts')
const { phoneOutbox } = await import('./outbox.ts')
const { alertPayload, deliverToPhones, parseClient, parseServiceAccount, phonesView, removePhone, savePhone, signedJwt } = await import('./phone.ts')

const ID = '00000000-0000-4000-8000-000000000001'
const ID2 = '00000000-0000-4000-8000-000000000002'
const KEY = randomBytes(32).toString('base64')
const token = (n: number) => `phone-token-number-${n}:abc_DEF`

// Firebase, as far as Sentinel sees it.
type Sent = { token: string; data: { v: string; p: string }; android: { priority: string; ttl: string } }
let messages: Sent[] = []
let answer: (m: Sent) => { status: number; body?: unknown } = () => ({ status: 200 })
let signIns = 0
const realFetch = globalThis.fetch
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url)
  if (u === 'https://oauth2.googleapis.com/token') {
    signIns++
    return Response.json({ access_token: 'access', expires_in: 3600 })
  }
  if (u === 'https://fcm.googleapis.com/v1/projects/demo/messages:send') {
    assert.equal(new Headers(init!.headers).get('authorization'), 'Bearer access')
    const m = JSON.parse(String(init!.body)).message as Sent
    messages.push(m)
    const a = answer(m)
    return Response.json(a.body ?? {}, { status: a.status })
  }
  return realFetch(url, init)
}) as typeof fetch
after(() => void (globalThis.fetch = realFetch))

/** What the app does with a message. */
function open(m: Sent, key = KEY, id = ID): any {
  const b = Buffer.from(m.data.p, 'base64')
  const d = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64'), b.subarray(0, 12))
  d.setAAD(Buffer.from(id))
  d.setAuthTag(b.subarray(-16))
  return JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8'))
}
const fcmError = (status: number, errorCode: string) => () => ({ status, body: { error: { message: errorCode, details: [{ errorCode }] } } })

let clock = 0
onAlertEvent((e) => phoneOutbox.enqueue(e, clock))
const set = (id: string, status: 'up' | 'down') => state.set(id, { status, detail: `is ${status}`, lastCheck: clock, downStreak: status === 'down' ? 3 : 0, downMs: 0, since: clock })
const at = (ms: number) => evaluate((clock += ms))
const flush = () => phoneOutbox.flush(deliverToPhones)

beforeEach(() => {
  if (maintenance()) endMaintenance(clock)
  db.exec('DELETE FROM alerts; DELETE FROM phone_outbox; DELETE FROM phones; DELETE FROM subject_snoozes')
  saveSettings(structuredClone(DEFAULT_SETTINGS))
  clock = Date.now()
  for (const s of SERVICES) set(s.id, 'up')
  at(0)
  db.exec('DELETE FROM alerts; DELETE FROM phone_outbox')
  answer = () => ({ status: 200 })
  savePhone(ID, { name: 'Pixel', token: token(1), key: KEY })
  messages = []
})

test('an Alert reaches the phone, and Firebase cannot read it', async () => {
  set('gluetun', 'down')
  at(0)
  await flush()
  assert.equal(messages.length, 1)
  assert.equal(messages[0].token, token(1))
  assert.equal(messages[0].android.priority, 'HIGH')
  assert.doesNotMatch(JSON.stringify(messages[0]), /gluetun|Critical|service_down/)
  const p = open(messages[0])
  assert.equal(p.event, 'fired')
  assert.deepEqual([p.alert.severity, p.alert.subject, p.alert.value, p.alert.resolvedAt], ['Critical', 'gluetun', 'is down', null])
  assert.throws(() => open(messages[0], KEY, ID2))
  assert.throws(() => open(messages[0], randomBytes(32).toString('base64')))
  assert.ok(phonesView().phones[0].lastSentAt)
})

test('acknowledging and resolving are sent quietly', async () => {
  set('gluetun', 'down')
  at(0)
  await flush()
  acknowledge(openAlerts()[0].id)
  set('gluetun', 'up')
  at(5000)
  await flush()
  assert.deepEqual(messages.slice(1).map((m) => [open(m).event, m.android.priority]), [['acked', 'NORMAL'], ['resolved', 'NORMAL']])
})

test('a message waits while Firebase is unreachable, and keeps its ID', async () => {
  set('gluetun', 'down')
  at(0)
  answer = fcmError(503, 'UNAVAILABLE')
  await flush()
  assert.equal(phonesView().waitingSince, clock)
  answer = () => ({ status: 200 })
  await flush()
  await flush()
  assert.equal(messages.length, 2)
  assert.equal(open(messages[0]).id, open(messages[1]).id)
  assert.equal(phonesView().waitingSince, null)
})

test('an expired sign-in is renewed', async () => {
  set('gluetun', 'down')
  at(0)
  answer = () => ({ status: 401 })
  await flush()
  const before = signIns
  answer = () => ({ status: 200 })
  await flush()
  assert.equal(signIns, before + 1)
  assert.equal(phonesView().waitingSince, null)
})

test('a phone that removed the app is forgotten, and the other still gets its message', async () => {
  savePhone(ID2, { name: 'Tablet', token: token(2), key: KEY })
  answer = (m) => (m.token === token(1) ? fcmError(404, 'UNREGISTERED')() : { status: 200 })
  set('gluetun', 'down')
  at(0)
  await flush()
  assert.deepEqual(phonesView().phones.map((p) => p.name), ['Tablet'])
  assert.equal(open(messages[1], KEY, ID2).event, 'fired')
  assert.equal(phonesView().waitingSince, null)
})

test('Maintenance holds messages, and what came and went is never sent', async () => {
  startMaintenance(60, clock)
  set('sonarr', 'down')
  set('radarr', 'down')
  at(0)
  await flush()
  assert.equal(messages.length, 0)
  set('sonarr', 'up')
  at(5000)
  endMaintenance(clock)
  await flush()
  assert.deepEqual(messages.map((m) => [open(m).event, open(m).alert.subject]), [['fired', 'radarr']])
})

test('an Alert already on the phone that ends during Maintenance is still cleared there', async () => {
  set('sonarr', 'down')
  at(0)
  await flush()
  startMaintenance(60, clock)
  set('sonarr', 'up')
  at(5000)
  await flush()
  endMaintenance(clock)
  await flush()
  assert.deepEqual(messages.map((m) => open(m).event), ['fired', 'resolved'])
})

test('the longest message fits in what Firebase takes', async () => {
  set('gluetun', 'down')
  state.get('gluetun')!.detail = '☃'.repeat(5000)
  at(0)
  await flush()
  assert.ok(messages[0].data.p.length < 3900, String(messages[0].data.p.length))
})

test('phones are checked before they are saved', () => {
  const good = { name: 'Pixel', token: token(3), key: KEY }
  for (const [id, b] of [['nope', good], [ID2, { ...good, name: ' ' }], [ID2, { ...good, token: 'a b' }], [ID2, { ...good, key: 'short' }], [ID2, {}]] as const) assert.throws(() => savePhone(id, b))
  // A new address for a phone replaces the old one, and a reinstalled app replaces itself.
  savePhone(ID, good)
  savePhone(ID2, good)
  assert.deepEqual(phonesView().phones.map((p) => p.id), [ID2])
  for (let i = 3; i < 7; i++) savePhone(`00000000-0000-4000-8000-00000000000${i}`, { ...good, token: token(i + 10) })
  assert.throws(() => savePhone(ID, { ...good, token: token(20) }), /Remove one/)
  assert.equal(removePhone(ID2), true)
  assert.equal(removePhone(ID2), false)
})

test('Sentinel signs in to Firebase with its key', () => {
  const [h, b, s] = signedJwt(parseServiceAccount(JSON.stringify(ACCOUNT)), 1_000_000_000).split('.')
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, s, 'base64url'))
  const claims = JSON.parse(Buffer.from(b, 'base64url').toString())
  assert.deepEqual([claims.iss, claims.iat, claims.exp], ['sentinel@demo.example', 1_000_000, 1_003_600])
  assert.throws(() => parseServiceAccount('{}'), /project_id/)
  assert.throws(() => parseClient('{}'), /project_id/)
})

test('the API never gives out a phone’s key or address', async () => {
  const { startHttp } = await import('./http.ts')
  const server = startHttp()
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  // Dev mode allows only the Host names it knows, whatever port the test was given.
  const http = await import('node:http')
  const ask = (method: string, url: string, body?: unknown) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request(base + url, { method, headers: { host: 'localhost' } }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c)).on('end', () => resolve({ status: res.statusCode!, text }))
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  try {
    const put = await ask('PUT', `/api/phones/${ID2}`, { name: 'Tablet', token: token(2), key: KEY })
    assert.equal(put.status, 200)
    const got = await ask('GET', '/api/phones')
    assert.equal(JSON.parse(got.text).client.appId, '1:42:android:ab')
    for (const r of [put, got]) assert.ok(!r.text.includes(KEY) && !r.text.includes(token(2)) && !r.text.includes('PRIVATE'))
    assert.equal((await ask('PUT', `/api/phones/${ID2}`, { name: 'x' })).status, 400)
    assert.equal((await ask('POST', `/api/phones/${ID2}/test`)).status, 200)
    assert.equal(open(messages[0], KEY, ID2).event, 'test')
    answer = fcmError(404, 'UNREGISTERED')
    assert.equal((await ask('POST', `/api/phones/${ID2}/test`)).status, 409)
    assert.equal((await ask('DELETE', `/api/phones/${ID2}`)).status, 404)
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('a payload says when the Alert is already over', () => {
  set('gluetun', 'down')
  at(0)
  const alert = { ...openAlerts()[0], resolved_at: clock }
  assert.equal(JSON.parse(alertPayload({ id: 1, type: 'fired', alert, mention: false, queuedAt: 5 })).alert.resolvedAt, clock)
})
