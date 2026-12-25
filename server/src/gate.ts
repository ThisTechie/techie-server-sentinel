// The Gate: the only part of Sentinel that the internet can reach (docs/spec.md §20, ADR-0011).
//
// It runs as a program of its own, as a user with no rights, with no network and no secrets. All it does is
// check that a request was signed by a paired phone, and pass it on unchanged. Sentinel checks the signature
// again, and encrypts its answer for the phone, so somebody who took the Gate over could neither act as the
// Operator nor read what Sentinel says.
//
// Installed as a single file, so it must import nothing but Node itself.
import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'

/** `daily` signs what the app may do by itself; `confirmed` works only after the phone's screen lock is passed. */
export type Strength = 'daily' | 'confirmed'
/** Public keys, as SPKI in base64. */
export type PhoneKeys = { id: string } & Record<Strength, string>
export interface SignedRequest {
  phone: string
  strength: Strength
  signature: Buffer
  payload: Buffer
}

export const MAX_REQUEST = 2048
const MAX_ANSWER = 1024 * 1024

/** `1 <phone> <strength> <signature>`, a line break, then the signed text. Null for anything else. */
export function parseRequest(raw: Buffer): SignedRequest | null {
  if (raw.length > MAX_REQUEST) return null
  const end = raw.indexOf(10)
  const m = end < 0 ? null : raw.toString('latin1', 0, end).match(/^1 ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) (daily|confirmed) ([\w-]{80,96})$/)
  return m && { phone: m[1], strength: m[2] as Strength, signature: Buffer.from(m[3], 'base64url'), payload: raw.subarray(end + 1) }
}

/** Only P-256 keys: the kind Android keeps in its secure hardware. Throws for any other. */
export function readKey(spki: string): KeyObject {
  const key = createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Not a P-256 key')
  return key
}

/** The phone and the strength are signed too, so a signature cannot be passed off as another's. */
export const signedText = (phone: string, strength: Strength, payload: Buffer): Buffer => Buffer.concat([Buffer.from(`techie-sentinel-gate 1 ${phone} ${strength}\n`), payload])

export function isGenuine(r: SignedRequest, keys: PhoneKeys | undefined): boolean {
  if (!keys || keys.id !== r.phone) return false
  try {
    return verify('sha256', signedText(r.phone, r.strength, r.payload), { key: readKey(keys[r.strength]), dsaEncoding: 'der' }, r.signature)
  } catch {
    return false
  }
}

/** The whole body, or null if it is longer than `max`. */
async function read(from: http.IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of from) {
    size += (c as Buffer).length
    if (size > max) return null
    chunks.push(c as Buffer)
  }
  return Buffer.concat(chunks)
}

function passOn(socketPath: string, body: Buffer): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, method: 'POST', path: '/', headers: { 'Content-Length': body.length }, timeout: 20_000, agent: false }, (res) => {
      if (res.statusCode !== 200) {
        res.destroy()
        return resolve(null)
      }
      read(res, MAX_ANSWER).then(resolve, () => resolve(null))
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
    req.end(body)
  })
}

export function createGate(o: { phonesFile: string; sentinel: string }): http.Server {
  let busy = 0
  const answerTo = async (req: http.IncomingMessage): Promise<Buffer | 'refused' | 'unavailable'> => {
    const length = Number(req.headers['content-length'])
    if (req.method !== 'POST' || !(length > 0 && length <= MAX_REQUEST)) return 'refused'
    const raw = await read(req, MAX_REQUEST)
    const signed = raw && parseRequest(raw)
    if (!raw || !signed) return 'refused'
    let phones: PhoneKeys[]
    try {
      phones = JSON.parse(fs.readFileSync(o.phonesFile, 'utf8'))
    } catch {
      return 'refused'
    }
    if (!isGenuine(signed, phones.find((p) => p.id === signed.phone))) return 'refused'
    if (busy >= 8) return 'unavailable'
    busy++
    try {
      return (await passOn(o.sentinel, raw)) ?? 'unavailable'
    } finally {
      busy--
    }
  }
  const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10_000, connectionsCheckingInterval: 2000 }, async (req, res) => {
    let a: Awaited<ReturnType<typeof answerTo>>
    try {
      a = await answerTo(req)
    } catch {
      a = 'refused'
    }
    if (res.destroyed) return
    res.sendDate = false
    // Every refusal looks the same, and like an address where nothing is published.
    if (typeof a === 'string') res.writeHead(a === 'refused' ? 404 : 503, { 'Content-Length': 0, Connection: 'close' }).end()
    else res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': a.length, 'Cache-Control': 'no-store' }).end(a)
  })
  server.maxConnections = 64
  server.on('clientError', (_e, socket) => socket.destroy())
  return server
}

if (process.env.GATE_DIR && process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  const dir = process.env.GATE_DIR
  const server = createGate({ phonesFile: `${dir}/phones.json`, sentinel: `${dir}/sentinel.sock` })
  // systemd opened the socket, as root, and hands it over as file descriptor 3.
  if (process.env.LISTEN_FDS !== '1') throw new Error('The Gate must be started by its systemd socket')
  server.listen({ fd: 3 }, () => console.log('The Gate is open'))
  process.on('SIGTERM', () => process.exit(0))
}
