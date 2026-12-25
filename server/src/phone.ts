// Alert messages to the Operator's own phones (docs/spec.md §19, ADR-0010). They go out through Firebase
// Cloud Messaging, so a phone gets them without being on the tailnet. What they say is encrypted with a
// key that only Sentinel and that phone hold: Google passes them on but cannot read them.
import { createCipheriv, createSign, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { onAlertEvent, toAlert } from './alerts.ts'
import { ENV } from './config.ts'
import { db } from './db.ts'
import { onMaintenance } from './maintenance.ts'
import { phoneOutbox, type Delivery, type DeliveryResult } from './outbox.ts'
import { remoteView } from './remotePhones.ts'
import type { PhoneClient, PhonesView } from './types.ts'
import { errMsg, fetchWithTimeout, log } from './util.ts'

/** A request about a phone that cannot be carried out, with a message for the Operator. */
export class PhoneError extends Error {}

// ---------- setup ----------

export interface ServiceAccount {
  projectId: string
  email: string
  privateKey: string
}

const text = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !v) throw new Error(`${what} is missing`)
  return v
}

/** The key file Sentinel signs in to Firebase with. */
export function parseServiceAccount(json: string): ServiceAccount {
  const f = JSON.parse(json)
  return { projectId: text(f.project_id, 'project_id'), email: text(f.client_email, 'client_email'), privateKey: text(f.private_key, 'private_key') }
}

/** Firebase's google-services.json: what an app needs in order to be sent messages. None of it is secret. */
export function parseClient(json: string): PhoneClient {
  const f = JSON.parse(json)
  const c = f.client?.[0]
  return {
    projectId: text(f.project_info?.project_id, 'project_id'),
    senderId: text(f.project_info?.project_number, 'project_number'),
    appId: text(c?.client_info?.mobilesdk_app_id, 'mobilesdk_app_id'),
    apiKey: text(c?.api_key?.[0]?.current_key, 'current_key'),
  }
}

function load(): { account: ServiceAccount; client: PhoneClient } | null {
  if (!ENV.fcmServiceAccount && !ENV.fcmClient) return null
  try {
    if (!ENV.fcmServiceAccount || !ENV.fcmClient) throw new Error('SENTINEL_FCM_SERVICE_ACCOUNT and SENTINEL_FCM_CLIENT must both be set')
    const account = parseServiceAccount(fs.readFileSync(ENV.fcmServiceAccount, 'utf8'))
    const client = parseClient(fs.readFileSync(ENV.fcmClient, 'utf8'))
    if (account.projectId !== client.projectId) throw new Error('the two Firebase files are from different projects')
    return { account, client }
  } catch (e) {
    log.error('Phone messages are off:', errMsg(e))
    return null
  }
}

const setup = load()

// ---------- phones ----------

interface PhoneRow {
  id: string
  name: string
  token: string
  key: string
  added_at: number
  last_sent_at: number | null
}

const MAX_PHONES = 5
const phones = () => db.prepare('SELECT * FROM phones ORDER BY added_at').all() as unknown as PhoneRow[]

export function phonesView(): PhonesView {
  return {
    configured: !!setup,
    client: setup?.client ?? null,
    phones: phones().map((p) => ({ id: p.id, name: p.name, addedAt: p.added_at, lastSentAt: p.last_sent_at })),
    waitingSince: phoneOutbox.oldestQueued(),
    remote: remoteView(),
  }
}

/** Adds a phone, or takes its new address: Firebase changes that now and then. */
export function savePhone(id: string, b: { name?: unknown; token?: unknown; key?: unknown }, now = Date.now()): void {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new PhoneError('Invalid phone ID')
  const name = typeof b?.name === 'string' ? b.name.trim() : ''
  if (!name || name.length > 60) throw new PhoneError('Invalid phone name')
  if (typeof b.token !== 'string' || !/^[\w:.\-]{20,4096}$/.test(b.token)) throw new PhoneError('Invalid phone token')
  if (typeof b.key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(b.key)) throw new PhoneError('Invalid phone key')
  const all = phones()
  if (!all.some((p) => p.id === id) && all.length >= MAX_PHONES) throw new PhoneError(`Sentinel can message ${MAX_PHONES} phones. Remove one first.`)
  // The same installation after its data was cleared: it has a new ID but may keep its address.
  db.prepare('DELETE FROM phones WHERE token = ? AND id <> ?').run(b.token, id)
  db.prepare('INSERT INTO phones (id, name, token, key, added_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, token = excluded.token, key = excluded.key').run(id, name, b.token, b.key, now)
}

export function removePhone(id: string): boolean {
  return db.prepare('DELETE FROM phones WHERE id = ?').run(id).changes > 0
}

// ---------- what a message says ----------

/** AES-256-GCM: a random 12-byte nonce, the ciphertext, then the 16-byte tag, in base64. Bound to what it is for, such as one phone. */
export function seal(plain: string, key: string, boundTo: string): string {
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), nonce)
  c.setAAD(Buffer.from(boundTo))
  return Buffer.concat([nonce, c.update(plain, 'utf8'), c.final(), c.getAuthTag()]).toString('base64')
}

/** Firebase takes 4 KB at most, and encryption and base64 add a third. */
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export function alertPayload(d: Delivery, now = Date.now()): string {
  const a = toAlert(d.alert)
  return JSON.stringify({
    // The phone ignores an ID it has seen, so that a message sent twice buzzes once.
    id: `${d.id}-${d.queuedAt}`,
    event: d.type,
    sentAt: now,
    alert: { ...a, subject: cut(a.subject, 120), value: cut(a.value, 400) },
  })
}

// ---------- Firebase ----------

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url')

export function signedJwt(a: ServiceAccount, now = Date.now()): string {
  const iat = Math.floor(now / 1000)
  const body = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(
    JSON.stringify({ iss: a.email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: TOKEN_URL, iat, exp: iat + 3600 }),
  )}`
  return `${body}.${createSign('RSA-SHA256').update(body).sign(a.privateKey).toString('base64url')}`
}

let access: { token: string; until: number } | null = null

async function accessToken(a: ServiceAccount): Promise<string> {
  if (access && Date.now() < access.until) return access.token
  const r = await fetchWithTimeout(
    TOKEN_URL,
    { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signedJwt(a) }) },
    10_000,
  )
  if (!r.ok) throw new Error(`Firebase sign-in failed: HTTP ${r.status}`)
  const j = (await r.json()) as { access_token: string; expires_in: number }
  access = { token: j.access_token, until: Date.now() + (j.expires_in - 120) * 1000 }
  return access.token
}

type Sent = 'ok' | 'refused' | 'gone'

/** Throws when it should be tried again. */
async function send(p: PhoneRow, payload: string, urgent: boolean): Promise<Sent> {
  if (!setup) return 'refused'
  const r = await fetchWithTimeout(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(setup.account.projectId)}/messages:send`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken(setup.account)}`, 'Content-Type': 'application/json' },
      // Data only, so that the app itself decides what to show. A phone that is off for a day has missed it.
      body: JSON.stringify({ message: { token: p.token, data: { v: '1', p: seal(payload, p.key, p.id) }, android: { priority: urgent ? 'HIGH' : 'NORMAL', ttl: '86400s' } } }),
    },
    10_000,
  )
  if (r.ok) {
    db.prepare('UPDATE phones SET last_sent_at = ? WHERE id = ?').run(Date.now(), p.id)
    return 'ok'
  }
  const e = (await r.json().catch(() => null)) as { error?: { message?: string; details?: { errorCode?: string }[] } } | null
  const code = e?.error?.details?.find((d) => d.errorCode)?.errorCode
  if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH') return 'gone'
  if (r.status === 401) access = null
  if (r.status === 400) {
    log.error(`Firebase refused a message for ${p.name}:`, e?.error?.message ?? 'HTTP 400')
    return 'refused'
  }
  throw new Error(`Firebase answered HTTP ${r.status}${code ? ` (${code})` : ''}`)
}

function forget(p: PhoneRow): void {
  removePhone(p.id)
  log.warn(`${p.name} no longer takes messages, so it was removed. Turn Alerts on again in the app to add it back.`)
}

/** One phone that has to wait does not stop the others: each ignores a message it already has. */
export async function deliverToPhones(d: Delivery): Promise<DeliveryResult> {
  const payload = alertPayload(d)
  const urgent = d.type !== 'acked' && d.type !== 'resolved' && d.alert.resolved_at === null
  let failed: unknown
  for (const p of phones()) {
    try {
      if ((await send(p, payload, urgent)) === 'gone') forget(p)
    } catch (e) {
      failed = e
    }
  }
  if (failed) throw failed
  return 'ok'
}

export async function testPhone(id: string): Promise<void> {
  const p = phones().find((x) => x.id === id)
  if (!p) throw new PhoneError('Sentinel does not know this phone')
  if (!setup) throw new PhoneError('Phone messages are not set up on the Host')
  let sent: Sent
  try {
    sent = await send(p, JSON.stringify({ id: `test-${Date.now()}`, event: 'test', sentAt: Date.now() }), true)
  } catch (e) {
    throw new PhoneError(`The message could not be sent: ${errMsg(e)}`)
  }
  if (sent === 'gone') forget(p)
  if (sent !== 'ok') throw new PhoneError('Firebase refused the message. Turn Alerts off and on again in the app.')
}

export function startPhones(): void {
  if (!setup) return
  const flush = () => void phoneOutbox.flush(deliverToPhones).catch((e) => log.error('Sending phone messages failed:', errMsg(e)))
  onAlertEvent((e) => {
    if (!phones().length) return
    phoneOutbox.enqueue(e)
    flush()
  })
  onMaintenance(flush)
  setInterval(flush, 15_000)
  flush()
}
