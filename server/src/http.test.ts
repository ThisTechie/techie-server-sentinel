// The Dashboard's access rules, over the Unix socket it uses in production.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-http-test-'))
const socket = path.join(dir, 'dashboard.sock')
process.env.SENTINEL_DB = path.join(dir, 'db.sqlite3')
process.env.SENTINEL_SOCKET = socket
process.env.SENTINEL_APP_DIR = path.join(dir, 'app')
process.env.SENTINEL_WEB_DIST = path.join(dir, 'web')
process.env.SENTINEL_OPERATOR_LOGIN = 'op@example.com'
process.env.SENTINEL_TAILNET_NAME = 'host.example.ts.net'
delete process.env.SENTINEL_DEV
const { startHttp } = await import('./http.ts')
const { maintenance } = await import('./maintenance.ts')
const { parseServeStatus } = await import('./exposure.ts')

// As if the last run had been killed: the socket file is there, but nobody listens.
const stale = net.createServer().listen(socket)
await new Promise((r) => stale.once('listening', r))
fs.linkSync(socket, `${socket}.keep`)
await new Promise((r) => stale.close(r))
fs.renameSync(`${socket}.keep`, socket)

const server = startHttp()
await new Promise((r) => server.once('listening', r))
after(() => {
  server.close()
  server.closeAllConnections()
})

/** What `tailscale serve` sends to a Unix socket. */
const VIA = { host: 'localhost', 'x-forwarded-host': 'host.example.ts.net:8445', 'tailscale-user-login': 'op@example.com' }
function ask(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, method, path: url, headers }, (res) => {
      let text = ''
      res.on('data', (c) => (text += c))
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

test('only the Operator, at the Dashboard address, gets in', async () => {
  assert.equal((await ask('GET', '/api/settings', VIA)).status, 200)
  assert.equal((await ask('GET', '/api/settings', { ...VIA, 'tailscale-user-login': 'other@example.com' })).status, 403)
  const { 'tailscale-user-login': _, ...anonymous } = VIA
  assert.equal((await ask('GET', '/api/settings', anonymous)).status, 403)
  assert.equal((await ask('GET', '/api/settings', { ...VIA, 'x-forwarded-host': 'evil.example' })).status, 421)
  assert.equal((await ask('GET', '/api/settings', { ...VIA, host: 'host.example.ts.net:8445', 'x-forwarded-host': '' })).status, 421)
  assert.equal(fs.statSync(socket).mode & 0o777, 0o600)
})

test('an address that cannot be read is answered, and only the Operator learns why', async () => {
  for (const url of ['//', '//[', 'http://x:99999/']) {
    assert.equal((await ask('GET', url, VIA)).status, 400)
    assert.equal((await ask('GET', url, { ...VIA, 'tailscale-user-login': 'other@example.com' })).status, 403)
  }
})

test('changes are accepted only from the Dashboard itself', async () => {
  const body = { rule: 'cpu_temp', hours: 1 }
  assert.equal((await ask('POST', '/api/snoozes', { ...VIA, origin: 'https://host.example.ts.net:8445' }, body)).status, 200)
  assert.equal((await ask('POST', '/api/snoozes', { ...VIA, origin: 'https://evil.example' }, body)).status, 403)
  assert.equal((await ask('POST', '/api/snoozes', { ...VIA, 'sec-fetch-site': 'same-site' }, body)).status, 403)
})

test('a snooze can cover one Alert or a rule', async () => {
  assert.equal((await ask('POST', '/api/snoozes', VIA, { alert: 12345, hours: 1 })).status, 404)
  assert.equal((await ask('POST', '/api/snoozes', VIA, { rule: 'nope', hours: 1 })).status, 400)
  assert.equal((await ask('POST', '/api/snoozes', VIA, { hours: 1 })).status, 400)
  assert.equal((await ask('DELETE', '/api/snoozes/cpu_temp?subject=', VIA)).status, 200)
})

test('settings changed elsewhere are not overwritten, and bad values are refused', async () => {
  const first = (await ask('GET', '/api/settings', VIA)).body
  const save = (settings: unknown, revision?: string) => ask('PUT', '/api/settings', { ...VIA, ...(revision ? { 'if-match': revision } : {}) }, settings)
  const changed = { ...first.settings, reminderMinutes: 60 }
  assert.equal((await save(changed)).status, 409)
  const saved = await save(changed, first.revision)
  assert.equal(saved.status, 200)
  assert.notEqual(saved.body.revision, first.revision)
  assert.equal((await save({ ...first.settings, reminderMinutes: 15 }, first.revision)).status, 409)
  const bad = (patch: object) => save({ ...saved.body.settings, ...patch }, saved.body.revision)
  assert.equal((await bad({ intervals: { ...first.settings.intervals, smartHours: 0 } })).status, 400)
  assert.equal((await bad({ services: { plex: { group: 'servers', critical: false, alerts: 'some' } } })).status, 400)
  assert.equal((await ask('GET', '/api/settings', VIA)).body.settings.reminderMinutes, 60)
})

test('Maintenance starts, shows its end, and stops', async () => {
  const set = (minutes: unknown) => ask('POST', '/api/maintenance', VIA, { minutes })
  for (const bad of [1, 5000, 'x', undefined]) assert.equal((await set(bad)).status, 400)
  assert.equal((await set(60)).status, 200)
  assert.ok(maintenance()!.until > Date.now())
  assert.equal((await set(0)).status, 200)
  assert.equal(maintenance(), null)
})

test('the exposure list recognises the socket as Sentinel', () => {
  const st = { AllowFunnel: { 'h:8445': true }, Web: { 'h:8445': { Handlers: { '/': { Proxy: `unix:${socket}` } } } } }
  const p = parseServeStatus(st, ['8445/'], 8445)
  assert.equal(p.selfExposed, true)
  assert.deepEqual(p.exposures, [{ address: '8445/', serves: 'Sentinel', approved: false }])
})

test('a new version of the app is offered once it is all there, and only to the Operator', async () => {
  const offered = async () => (await ask('GET', '/api/state', VIA)).body.app
  const put = (o: object) => fs.writeFileSync(path.join(dir, 'app', 'app.json'), JSON.stringify(o))
  const good = { versionCode: 32, versionName: '0.1.1', sha256: 'a'.repeat(64), notes: 'Better' }
  assert.equal(await offered(), null)
  assert.equal((await ask('GET', '/api/app/apk', VIA)).status, 404)
  fs.mkdirSync(path.join(dir, 'app'))
  put(good)
  assert.equal(await offered(), null)
  // JSON, only because that is what ask() reads.
  fs.writeFileSync(path.join(dir, 'app', 'techie-msa-32.apk'), '"apk"')
  assert.deepEqual(await offered(), { ...good, size: 5 })
  assert.deepEqual(await ask('GET', '/api/app/apk', VIA), { status: 200, body: 'apk' })
  assert.equal((await ask('GET', '/api/app/apk', { ...VIA, 'tailscale-user-login': 'other@example.com' })).status, 403)
  for (const bad of [{ versionCode: '../../x' }, { versionCode: 0 }, { versionName: '<b>' }, { sha256: 'x' }]) {
    put({ ...good, ...bad })
    assert.equal(await offered(), null)
  }
})

test('a download that is cut off does not leave its file open', async () => {
  const big = Buffer.alloc(8 * 1024 * 1024)
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'web'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'app', 'app.json'), JSON.stringify({ versionCode: 33, versionName: '0.1.2', sha256: 'a'.repeat(64) }))
  const files = { '/api/app/apk': path.join(dir, 'app', 'techie-msa-33.apk'), '/big.js': path.join(dir, 'web', 'big.js') }
  for (const [url, file] of Object.entries(files)) {
    fs.writeFileSync(file, big)
    const isOpen = () => fs.readdirSync('/proc/self/fd').some((fd) => {
      try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`) === file
      } catch {
        return false
      }
    })
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ socketPath: socket, path: url, headers: VIA }, (res) => {
        assert.equal(res.statusCode, 200)
        res.on('error', () => {})
        res.once('data', () => {
          assert.ok(isOpen(), `${url} is being read`)
          res.destroy()
          resolve()
        })
      })
      req.on('error', reject)
    })
    for (let i = 0; i < 100 && isOpen(); i++) await new Promise((r) => setTimeout(r, 10))
    assert.ok(!isOpen(), `${url} was closed`)
  }
})
