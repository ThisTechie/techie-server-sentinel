import fs from 'node:fs'
import { createHash } from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { pipeline, type Readable } from 'node:stream'
import { acknowledge, olderAlerts, snooze, snoozeAlert, unsnooze } from './alerts.ts'
import { appRelease, openApk } from './appRelease.ts'
import { BackupInputError, backupView, PeopleOnline, pauseBackups, runBackupNow, saveBackupSettings } from './backup.ts'
import { ENV, RULE_INFO } from './config.ts'
import { getSettings, kvGet, saveSettings } from './db.ts'
import { startWake, WakeError } from './homePc.ts'
import { discordChannels, discordGuilds, sendReport, sendTestMessage } from './discord.ts'
import { exposureState } from './exposure.ts'
import { history, RANGE_SECONDS, spaceHistory } from './history.ts'
import { onSample, ring } from './live.ts'
import { buildReport, type ReportKind } from './reports.ts'
import { liveView, metricsView, recentView } from './recent.ts'
import { snapshot } from './snapshot.ts'
import { endMaintenance, MAX_MINUTES, startMaintenance } from './maintenance.ts'
import { DecisionError, decide, mediaConfigured, mediaView, NeedsConfirmation, PROFILES, requestersView } from './media.ts'
import { PairingError, pairPhone, unpairPhone } from './remotePhones.ts'
import { PhoneError, phonesView, removePhone, savePhone, testPhone } from './phone.ts'
import { checkTvApp, setTvAppInterval, skipTvApp, startTvInstall, TvAppError, TvInUse, tvAppView, unskipTvApp } from './tvApp.ts'
import type { HistoryRange, MediaQuality, Settings, SettingsPayload } from './types.ts'
import { checkDueSources } from './updates.ts'
import { errMsg, log } from './util.ts'

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://image.tmdb.org; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS })
  res.end(json)
}

/** Closes both ends whichever stops first. `pipe` would leave the file open when a download is cut off. */
const stream = (from: Readable, res: http.ServerResponse): void => void pipeline(from, res, () => {})

async function readJson<T>(req: http.IncomingMessage): Promise<T> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > 256 * 1024) throw new HttpError(413, 'Body too large')
    chunks.push(c as Buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as T
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

// ---------- access (ADR-0004, ADR-0008) ----------

const ALLOWED_HOSTS = new Set([`${ENV.tailnetName}:${ENV.dashboardPort}`, ENV.tailnetName])
if (ENV.dev) for (const h of ['127.0.0.1', 'localhost']) for (const p of ['', `:${ENV.port}`, ':5198']) ALLOWED_HOSTS.add(h + p)

function authorise(req: http.IncomingMessage): void {
  // Over a socket, `tailscale serve` sends the address that was asked for only as the forwarded one.
  const host = String((ENV.socket ? req.headers['x-forwarded-host'] : req.headers.host) ?? '')
  if (!ALLOWED_HOSTS.has(host)) throw new HttpError(421, 'Wrong host')
  if (!ENV.dev && req.headers['tailscale-user-login'] !== ENV.operatorLogin) throw new HttpError(403, 'Only the Operator can use the Dashboard')
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin') throw new HttpError(403, 'Cross-site request refused')
    const origin = req.headers.origin
    if (origin && new URL(origin).host !== host) throw new HttpError(403, 'Cross-origin request refused')
  }
}

// ---------- settings ----------

const revision = () => createHash('sha256').update(JSON.stringify(getSettings())).digest('hex').slice(0, 16)

function settingsPayload(): SettingsPayload {
  const s = getSettings()
  return {
    settings: s,
    revision: revision(),
    rules: RULE_INFO,
    discordGuilds: discordGuilds(),
    discordChannels: discordChannels(s.discord.guildId),
    mediaConfigured: mediaConfigured(),
    access: {
      address: `https://${ENV.tailnetName}:${ENV.dashboardPort}`,
      login: ENV.operatorLogin,
      botTokenSet: !!ENV.discordToken,
      deadmanSet: !!ENV.deadmanUrl,
      deadmanLastPing: kvGet<number>('deadman.lastPing'),
      gate: ENV.gateDir ? '443/phone' : null,
    },
  }
}

const isNum = (v: unknown, lo = -Infinity, hi = Infinity) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi

function validateSettings(s: Settings): void {
  const bad = (what: string) => {
    throw new HttpError(400, `Invalid setting: ${what}`)
  }
  if (!s || typeof s !== 'object') bad('body')
  for (const r of s.rules ?? []) {
    if (!['Info', 'Warning', 'Critical'].includes(r.severity)) bad(`${r.id} severity`)
    if (!['policy', 'always', 'never'].includes(r.mention)) bad(`${r.id} mention`)
    if (r.threshold !== null && !isNum(r.threshold)) bad(`${r.id} threshold`)
    if (!isNum(r.holdSeconds, 0, 86_400)) bad(`${r.id} hold`)
  }
  if (![0, 15, 30, 60].includes(s.reminderMinutes)) bad('reminder interval')
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.reports?.dailyTime ?? '')) bad('report time')
  for (const v of Object.values(s.discord ?? {})) if (typeof v !== 'string' || (v && !/^\d{5,25}$/.test(v))) bad('Discord ID')
  if (s.presence !== undefined && !['media', 'all', 'off'].includes(s.presence)) bad('bot presence')
  for (const g of s.groups ?? []) if (typeof g?.id !== 'string' || typeof g.name !== 'string') bad('group')
  for (const [id, v] of Object.entries(s.services ?? {})) if (typeof v?.group !== 'string' || typeof v.critical !== 'boolean' || !['all', 'down', 'none'].includes(v.alerts)) bad(`service ${id}`)
    else if (v.alertAfterMinutes != null && !isNum(v.alertAfterMinutes, 1, 1440)) bad('Alert after must be from 1 minute to 24 hours, or empty')
  const m = s.media
  if (m) {
    if (typeof m.approvals !== 'boolean' || typeof m.messages !== 'boolean') bad('media switches')
    if (!isNum(m.heavyPct, 1, 1000) || !isNum(m.tooBigPct, 1, 1000) || m.heavyPct > m.tooBigPct) bad('size limits: Heavy must not be above Too big')
    for (const [k, v] of Object.entries(m.requesters ?? {})) if (!/^\d{1,10}$/.test(k) || typeof v !== 'string' || (v && !/^\d{17,20}$/.test(v))) bad('Requester Discord ID')
  }
  for (const e of s.approvedExposures ?? []) if (typeof e !== 'string' || !/^\d{1,5}\/[\w\-./]*$/.test(e)) bad(`approved exposure ${e}`)
  const iv = s.intervals
  if (iv) {
    if (!isNum(iv.serviceSeconds, 15, 3600)) bad('service check interval')
    if (!isNum(iv.synologySeconds, 15, 3600)) bad('Synology interval')
    if (!isNum(iv.synologyTimeoutSeconds, 1, 30)) bad('Synology timeout')
    if (!isNum(iv.publicSeconds, 30, 3600)) bad('public address interval')
    if (!isNum(iv.aptHours, 1, 168) || !isNum(iv.otherUpdatesHours, 1, 168)) bad('update interval')
    if (!isNum(iv.funnelMinutes, 1, 60)) bad('Funnel interval')
    if (!isNum(iv.smartHours, 1, 168)) bad('drive health interval')
  }
  for (const v of Object.values(s.volumes ?? {})) {
    if (![v.warnPct, v.critPct].every((x) => isNum(x, 0, 100)) || ![v.warnGb, v.critGb].every((x) => isNum(x, 0)) || !isNum(v.forecastDays, 1, 365)) bad('volume thresholds')
  }
}

// ---------- live feed ----------

function liveStream(req: http.IncomingMessage, res: http.ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...SECURITY_HEADERS })
  res.write(`event: init\ndata: ${JSON.stringify(ring)}\n\n`)
  const off = onSample((s) => res.write(`data: ${JSON.stringify(s)}\n\n`))
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000)
  req.on('close', () => {
    off()
    clearInterval(ping)
  })
}

// ---------- routes ----------

async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const route = `${req.method} ${url.pathname}`
  let m: RegExpMatchArray | null

  if (route === 'GET /api/state') return send(res, 200, await snapshot())
  if (route === 'GET /api/recent') return send(res, 200, recentView())
  if (route === 'GET /api/metrics/live') return send(res, 200, liveView())
  if (route === 'GET /api/live') return liveStream(req, res)
  if (route === 'GET /api/history' || route === 'GET /api/space' || route === 'GET /api/metrics') {
    const range = url.searchParams.get('range') as HistoryRange
    if (!Object.hasOwn(RANGE_SECONDS, range)) throw new HttpError(400, 'Unknown range')
    if (route.endsWith('metrics')) return send(res, 200, await metricsView(range))
    return send(res, 200, route.endsWith('space') ? spaceHistory(range) : history(range))
  }
  if (route === 'GET /api/settings') return send(res, 200, settingsPayload())
  if (route === 'PUT /api/settings') {
    const body = await readJson<Settings>(req)
    if (req.headers['if-match'] !== revision()) throw new HttpError(409, 'Settings were changed in another tab or window. Reload this page, then make your change again.')
    validateSettings(body)
    saveSettings(body)
    log.info('Settings saved from the Dashboard')
    return send(res, 200, settingsPayload())
  }
  if (route === 'GET /api/alerts/older') {
    const [before, id] = ['before', 'id'].map((k) => Number(url.searchParams.get(k)))
    if (!isNum(before, 0) || !Number.isInteger(id)) throw new HttpError(400, 'Invalid position')
    return send(res, 200, olderAlerts(before, id))
  }
  if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/alerts\/(\d+)\/ack$/))) {
    const a = acknowledge(Number(m[1]))
    if (!a) throw new HttpError(404, 'No such Alert')
    return send(res, 200, { ok: true })
  }
  if (route === 'POST /api/snoozes') {
    const b = await readJson<{ rule?: string; alert?: number; hours: number }>(req)
    if (!isNum(b.hours, 0.25, 24 * 30)) throw new HttpError(400, 'Invalid duration')
    const until = Date.now() + b.hours * 3_600_000
    if (b.alert !== undefined) {
      if (!Number.isInteger(b.alert) || !snoozeAlert(b.alert, until)) throw new HttpError(404, 'No such Alert')
      return send(res, 200, { ok: true })
    }
    try {
      snooze(String(b.rule), until)
    } catch (e) {
      throw new HttpError(400, errMsg(e))
    }
    return send(res, 200, { ok: true })
  }
  if (req.method === 'DELETE' && (m = url.pathname.match(/^\/api\/snoozes\/([\w-]+)$/))) {
    unsnooze(m[1], url.searchParams.get('subject') ?? '')
    return send(res, 200, { ok: true })
  }
  if (route === 'POST /api/maintenance') {
    const { minutes } = await readJson<{ minutes: number }>(req)
    if (minutes !== 0 && !isNum(minutes, 5, MAX_MINUTES)) throw new HttpError(400, 'Maintenance can last from 5 minutes to 24 hours')
    if (minutes) startMaintenance(minutes)
    else endMaintenance()
    return send(res, 200, { ok: true })
  }
  if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/reports\/(daily|weekly)$/))) {
    const kind = m[1] as ReportKind
    const sent = await sendReport(kind).catch(() => false)
    return send(res, 200, { sent, report: buildReport(kind) })
  }
  if (route === 'GET /api/media') return send(res, 200, await mediaView())
  if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/media\/requests\/(\d+)\/decide$/))) {
    const b = await readJson<{ choice: MediaQuality | 'deny'; reason?: string; confirmed?: boolean }>(req)
    if (b.choice !== 'deny' && !Object.hasOwn(PROFILES, b.choice)) throw new HttpError(400, 'Invalid choice')
    if (b.reason !== undefined && typeof b.reason !== 'string') throw new HttpError(400, 'Invalid reason')
    try {
      await decide(Number(m[1]), b.choice, { reason: b.reason, confirmed: b.confirmed === true })
    } catch (e) {
      if (e instanceof NeedsConfirmation) return send(res, 409, { error: e.message, needsConfirmation: true })
      if (e instanceof DecisionError) throw new HttpError(409, e.message)
      throw e
    }
    return send(res, 200, { ok: true })
  }
  if (route === 'GET /api/media/requesters') {
    try {
      return send(res, 200, mediaConfigured() ? await requestersView() : [])
    } catch (e) {
      throw new HttpError(502, `Seerr could not be read: ${errMsg(e)}`)
    }
  }
  if (route === 'POST /api/media/test-message') {
    const b = await readJson<{ discordId: string }>(req)
    if (typeof b.discordId !== 'string' || !/^\d{17,20}$/.test(b.discordId)) throw new HttpError(400, 'Enter a Discord user ID first')
    return send(res, 200, { result: await sendTestMessage(b.discordId) })
  }
  if (route === 'GET /api/backup') return send(res, 200, backupView())
  if (route === 'PUT /api/backup' || route === 'POST /api/backup/pause' || route === 'POST /api/backup/run') {
    const b = await readJson<{ days?: unknown; confirmed?: unknown }>(req)
    try {
      if (req.method === 'PUT') saveBackupSettings(b)
      else if (url.pathname.endsWith('/pause')) pauseBackups(b?.days)
      else runBackupNow(b?.confirmed === true)
    } catch (e) {
      if (e instanceof PeopleOnline) return send(res, 409, { error: e.message, needsConfirmation: true })
      if (e instanceof BackupInputError) throw new HttpError(400, e.message)
      throw e
    }
    log.info(`Backups: ${route} from the Dashboard`)
    return send(res, 200, backupView())
  }
  if (route === 'POST /api/home-pc/wake') {
    try {
      startWake('the Dashboard')
    } catch (e) {
      if (e instanceof WakeError) throw new HttpError(409, e.message)
      throw e
    }
    return send(res, 202, { ok: true })
  }
  if (route === 'GET /api/tv-app') return send(res, 200, tvAppView())
  if (route === 'PUT /api/tv-app' || route === 'POST /api/tv-app/install' || route === 'POST /api/tv-app/skip' || route === 'DELETE /api/tv-app/skip') {
    const b = await readJson<{ interval?: unknown; version?: unknown; confirmed?: unknown }>(req)
    try {
      if (req.method === 'PUT') setTvAppInterval(b?.interval)
      else if (req.method === 'DELETE') unskipTvApp()
      else if (url.pathname.endsWith('/skip')) skipTvApp(b?.version)
      else await startTvInstall(b?.version, b?.confirmed === true, 'the Dashboard')
    } catch (e) {
      if (e instanceof TvInUse) return send(res, 409, { error: e.message, needsConfirmation: true })
      if (e instanceof TvAppError) throw new HttpError(409, e.message)
      throw e
    }
    return send(res, 200, tvAppView())
  }
  if (route === 'GET /api/app/apk') {
    const r = appRelease()
    if (!r) throw new HttpError(404, 'There is no new version of the app')
    res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': r.size, 'Cache-Control': 'no-store', ...SECURITY_HEADERS })
    stream(openApk(r), res)
    return
  }
  if (route === 'GET /api/phones') return send(res, 200, phonesView())
  if ((m = url.pathname.match(/^\/api\/phones\/([\w-]+)(\/test)?$/))) {
    const [, id, isTest] = m
    try {
      if (req.method === 'PUT' && !isTest) savePhone(id, await readJson(req))
      else if (req.method === 'POST' && isTest) await testPhone(id)
      else if (req.method === 'DELETE' && !isTest) {
        if (!removePhone(id)) throw new HttpError(404, 'No such phone')
      } else throw new HttpError(405, 'Method not allowed')
    } catch (e) {
      if (e instanceof PhoneError) throw new HttpError(isTest ? 409 : 400, e.message)
      throw e
    }
    if (!isTest) log.info(`Phones: ${req.method === 'PUT' ? 'saved' : 'removed'} one`)
    return send(res, 200, phonesView())
  }
  if ((m = url.pathname.match(/^\/api\/remote\/([\w-]+)$/))) {
    if (req.method === 'PUT') {
      try {
        pairPhone(m[1], await readJson(req))
      } catch (e) {
        if (e instanceof PairingError) throw new HttpError(400, e.message)
        throw e
      }
    } else if (req.method !== 'DELETE') throw new HttpError(405, 'Method not allowed')
    else if (!unpairPhone(m[1])) throw new HttpError(404, 'No such phone')
    log.info(`Phones: ${req.method === 'PUT' ? 'paired' : 'unpaired'} one`)
    return send(res, 200, phonesView())
  }
  if (route === 'POST /api/updates/check') {
    void checkDueSources(true)
    void checkTvApp(true)
    return send(res, 202, { ok: true })
  }
  throw new HttpError(404, 'Not found')
}

function serveStatic(res: http.ServerResponse, pathname: string): void {
  const root = path.resolve(ENV.webDist)
  let file = path.resolve(root, `.${decodeURIComponent(pathname)}`)
  if (!file.startsWith(root + path.sep) && file !== root) throw new HttpError(400, 'Bad path')
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html')
  if (!fs.existsSync(file)) throw new HttpError(503, 'The Dashboard has not been built. Run `npm run build` in web/.')
  const immutable = pathname.startsWith('/assets/')
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...SECURITY_HEADERS,
  })
  stream(fs.createReadStream(file), res)
}

export function startHttp(): http.Server {
  const server = http.createServer(async (req, res) => {
    try {
      if (exposureState().selfExposed) throw new HttpError(503, 'The Dashboard is published to the internet by Tailscale Funnel, so Sentinel refuses to serve it.')
      authorise(req)
      const url = URL.parse(req.url ?? '/', 'http://x')
      if (!url) throw new HttpError(400, 'Bad address')
      if (url.pathname.startsWith('/api/')) await api(req, res, url)
      else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(res, url.pathname)
      else throw new HttpError(405, 'Method not allowed')
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500
      if (status === 500) log.error(`${req.method} ${req.url?.split('?')[0]}:`, e)
      if (!res.headersSent) send(res, status, { error: e instanceof HttpError ? e.message : 'Internal error' })
      else res.end()
    }
  })
  if (ENV.socket) {
    // Left behind if the last run was killed.
    if (fs.lstatSync(ENV.socket, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(ENV.socket)
    server.listen(ENV.socket, () => {
      fs.chmodSync(ENV.socket, 0o600)
      log.info(`Dashboard API on ${ENV.socket}`)
    })
    return server
  }
  server.listen(ENV.port, '127.0.0.1', () => log.info(`Dashboard API on http://127.0.0.1:${ENV.port}${ENV.dev ? ' (dev: no login required)' : ''}`))
  return server
}
