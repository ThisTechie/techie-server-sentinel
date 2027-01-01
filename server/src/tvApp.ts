// The TV App: Moonfin on the Operator's Samsung TV. Sentinel looks for new versions, gets them ready, and
// installs one only when the Operator says so (docs/spec.md §22, ADR-0012).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { ENV } from './config.ts'
import { kvGet, kvSet } from './db.ts'
import type { TvAppInstall, TvAppInterval, TvAppView } from './types.ts'
import { newerVersion } from './updates.ts'
import { errMsg, fetchJson, fetchWithTimeout, log, run } from './util.ts'

export const TV_APP = 'Moonfin'
const APP_ID = 'MoonfinApp.moonfin'
const RELEASE_URL = 'https://api.github.com/repos/Moonfin-Client/Smart-TV/releases/latest'
/** Samsung's tools and a developer certificate. Pinned, so that what runs here never changes by itself. */
const TOOLS = 'ghcr.io/georift/install-jellyfin-tizen@sha256:d872a8b7fdb8f9c52e8181a76d3f320fda585c0e059d65d800d2aadad27f0a66'
const MAX_BYTES = 100_000_000
const HOUR = 3_600_000
const DAY = 24 * HOUR

export const TV_APP_INTERVALS: Record<TvAppInterval, number> = { daily: DAY, weekly: 7 * DAY, biweekly: 14 * DAY, monthly: 30 * DAY }

export class TvAppError extends Error {}
/** Something is playing on the TV, so installing now would interrupt it. */
export class TvInUse extends Error {}

export interface Release {
  version: string
  publishedAt: number
  url: string
  sha256: string
  notes: string
}

/** `closed`: the TV is on, but does not accept installs, because Developer mode is off. */
export type TvPower = 'on' | 'off' | 'closed'

export interface TvIo {
  latest(): Promise<Release>
  /** Downloads and checks the package, unless it is already here. */
  prepare(r: Release): Promise<void>
  power(): Promise<TvPower>
  /** The version on the TV, or null when the app is not on it. */
  installed(): Promise<string | null>
  /** Installs the prepared package, and gives the version then on the TV. Undefined when the TV took it but did not say. */
  install(r: Release): Promise<string | null | undefined>
  /** What the TV is playing from the Host, such as "Jellyfin", or null. */
  playing(): Promise<string | null>
  now(): number
}

// ---------- what is remembered ----------

interface Stored {
  interval: TvAppInterval
  /** The last check that worked, and the last one tried. */
  checkedAt: number | null
  triedAt: number | null
  error: string | null
  release: Release | null
  /** `version` is null when the app was not on the TV. Null altogether until the TV has been asked. */
  installed: { version: string | null; at: number } | null
  skipped: string | null
  /** The version that is downloaded and checked. */
  ready: string | null
  /** An install began, so what was last seen on the TV may be out of date. */
  askAgain: boolean
}

const KEY = 'tvApp'
const state: Stored = { interval: 'daily', checkedAt: null, triedAt: null, error: null, release: null, installed: null, skipped: null, ready: null, askAgain: false, ...kvGet<Partial<Stored>>(KEY) }
/** Kept in memory only: a restart of Sentinel ends it. */
let installing: TvAppInstall | null = null

const listeners = new Set<() => void>()
/** Called when an update is found, skipped or installed. */
export function onTvApp(f: () => void): void {
  listeners.add(f)
}
function changed(patch: Partial<Stored> = {}): void {
  Object.assign(state, patch)
  kvSet(KEY, state)
  listeners.forEach((f) => f())
}

export const tvAppConfigured = () => !!ENV.tvHost

/** The version the Operator can install now, or null. */
function offered(): Release | null {
  const { release: r, installed: i, skipped, ready } = state
  return r && i?.version && newerVersion(i.version, r.version) && r.version === ready && r.version !== skipped ? r : null
}

/** Null when no TV is set up. */
export function tvAppView(): TvAppView | null {
  if (!tvAppConfigured()) return null
  const r = state.release
  const o = offered()
  return {
    name: TV_APP,
    interval: state.interval,
    checkedAt: state.checkedAt,
    error: state.error,
    installed: state.installed,
    latest: r && { version: r.version, publishedAt: r.publishedAt, notes: r.notes },
    offered: o?.version ?? null,
    skipped: r && state.skipped === r.version && state.installed?.version !== r.version ? r.version : null,
    install: installing,
  }
}

/** What goes through the Gate: an Offer or an install, and nothing while there is neither. */
export function tvAppNews(): Pick<TvAppView, 'name' | 'installed' | 'latest' | 'offered' | 'install'> | null {
  const v = tvAppView()
  return v && (v.offered || v.install) ? { name: v.name, installed: v.installed, latest: v.latest, offered: v.offered, install: v.install } : null
}

export function setTvAppInterval(v: unknown): void {
  if (typeof v !== 'string' || !Object.hasOwn(TV_APP_INTERVALS, v)) throw new TvAppError('Choose daily, weekly, every 2 weeks or monthly')
  changed({ interval: v as TvAppInterval })
}

/** Stops offering one version. The next one is offered as usual. */
export function skipTvApp(version: unknown): void {
  if (installing && !installing.endedAt) throw new TvAppError('It is being installed already')
  if (typeof version !== 'string' || offered()?.version !== version) throw new TvAppError('That version is no longer on offer')
  log.info(`TV App: ${TV_APP} ${version} skipped`)
  // How an earlier try went no longer matters.
  if (installing?.version === version) installing = null
  changed({ skipped: version })
}

/** Offers a skipped version again. */
export function unskipTvApp(): void {
  changed({ skipped: null })
}

// ---------- checking ----------

/** How an install went, by what the TV then has. */
const outcome = (wanted: string, has: string | null) =>
  has === wanted
    ? { ok: true, message: `${TV_APP} ${wanted} is installed.` }
    : { ok: false, message: `The TV took the package, but reports ${has ? `version ${has}` : `that ${TV_APP} is missing`}.` }

let readFailedAt = 0

/** Asks the TV which version it has. Does nothing while it is off, as what was last seen still holds. */
async function readInstalled(io: TvIo): Promise<void> {
  try {
    if ((await io.power()) !== 'on') return
    const version = await io.installed()
    readFailedAt = 0
    // The last install may have got through after all, or not.
    if (installing?.endedAt && !installing.ok && (installing.ok === null || installing.version === version)) {
      installing = { ...installing, endedAt: io.now(), ...outcome(installing.version, version) }
    }
    changed({ installed: { version, at: io.now() }, askAgain: false })
  } catch (e) {
    readFailedAt = io.now()
    log.warn('TV App: the installed version could not be read:', errMsg(e))
  }
}

let checking: Promise<void> | null = null
/** Runs often, and does only what is due. A failed check is tried again after an hour. */
export function checkTvApp(force = false, io: TvIo = REAL): Promise<void> {
  if (!tvAppConfigured()) return Promise.resolve()
  checking ??= check(force, io).finally(() => (checking = null))
  return checking
}

async function check(force: boolean, io: TvIo): Promise<void> {
  if (installing && !installing.endedAt) return
  const now = io.now()
  const due = now - (state.checkedAt ?? 0) >= TV_APP_INTERVALS[state.interval] && now - (state.triedAt ?? 0) >= HOUR
  // Apart from the schedule, because the TV may be off whenever that comes round.
  if (force || ((state.askAgain || now - (state.installed?.at ?? 0) >= DAY) && now - readFailedAt >= HOUR)) await readInstalled(io)
  if (force || due) {
    try {
      const release = await io.latest()
      if (release.version !== state.release?.version) log.info(`TV App: the latest ${TV_APP} is ${release.version}`)
      changed({ release, checkedAt: now, triedAt: now, error: null })
    } catch (e) {
      return failed(e, now)
    }
  }
  // The TV may say what it has long after the release was found, so this is not tied to the check above.
  const r = state.release
  const has = state.installed?.version
  if (!r || !has || !newerVersion(has, r.version) || state.ready === r.version) return
  if (!force && !due && now - (state.triedAt ?? 0) < HOUR) return
  try {
    await io.prepare(r)
    changed({ ready: r.version, error: null })
  } catch (e) {
    failed(e, now)
  }
}

function failed(e: unknown, now: number): void {
  log.warn('TV App check failed:', errMsg(e))
  changed({ triedAt: now, error: errMsg(e) })
}

// ---------- installing ----------

/** What to warn about before installing, or null. */
export async function tvInUse(io: TvIo = REAL): Promise<string | null> {
  const what = await io.playing().catch(() => null)
  return what && `The TV is playing something from ${what}. Installing now could interrupt it.`
}

/** Starts installing the version the Operator was shown. `done` gives the message to show at the end. */
export async function startTvInstall(version: unknown, confirmed: boolean, from: 'the Dashboard' | 'Discord' | 'the app', io: TvIo = REAL): Promise<{ message: string; done: Promise<string> }> {
  const check = () => {
    if (!tvAppConfigured()) throw new TvAppError('No TV is set up')
    if (installing && !installing.endedAt) throw new TvAppError(`${TV_APP} ${installing.version} is already being installed`)
    const r = offered()
    if (!r || r.version !== version) throw new TvAppError('That version is no longer on offer')
    return r
  }
  check()
  if (!confirmed) {
    const warning = await tvInUse(io)
    if (warning) throw new TvInUse(warning)
  }
  // Again, as another press may have come first.
  const r = check()
  const now: TvAppInstall = { version: r.version, startedAt: io.now(), endedAt: null, ok: null, message: `Installing ${TV_APP} ${r.version}. This takes about a minute…` }
  installing = now
  log.info(`TV App: installing ${TV_APP} ${r.version}, started from ${from}`)
  changed()
  const end = (ok: boolean | null, message: string) => {
    installing = { ...now, endedAt: io.now(), ok, message }
    log[ok === false ? 'warn' : 'info'](`TV App: ${message}`)
    changed()
    return message
  }
  const attempt = async () => {
    try {
      // A check may be talking to the TV, or replacing the package. None starts while this runs.
      await checking
      const power = await io.power()
      if (power === 'off') return end(false, 'The TV is off. Turn it on, then try again.')
      if (power === 'closed') return end(false, "The TV doesn't accept installs. Turn on Developer mode in its Apps, with this server's address, restart the TV, then try again.")
      await io.prepare(r)
      // If Sentinel stops halfway, the TV is asked again after the restart.
      state.askAgain = true
      kvSet(KEY, state)
      const on = await io.install(r)
      if (on === undefined) return end(null, `The TV took ${TV_APP} ${r.version}, but didn't say which version it has now. Sentinel will ask it again.`)
      Object.assign(state, { installed: { version: on, at: io.now() }, askAgain: false })
      const { ok, message } = outcome(r.version, on)
      return end(ok, message)
    } catch (e) {
      return end(false, `${TV_APP} ${r.version} was not installed: ${errMsg(e)}`)
    }
  }
  return { message: now.message, done: attempt() }
}

// ---------- GitHub ----------

interface GithubRelease {
  tag_name: string
  published_at: string
  html_url: string
  assets: { name: string; size: number; digest?: string | null; browser_download_url: string }[]
}

/** Takes only what it expects, because the version and addresses are used later. */
export function parseRelease(d: GithubRelease): Release {
  const version = String(d.tag_name).replace(/^v/, '')
  if (!/^\d{1,4}(\.\d{1,4}){1,3}$/.test(version)) throw new Error('The latest release has an unexpected version')
  const a = d.assets.find((x) => /^Moonfin_Tizen_Regular_v?[\d.]+\.wgt$/.test(x.name))
  if (!a) throw new Error(`Release ${version} has no package for this TV`)
  const sha256 = a.digest?.match(/^sha256:([0-9a-f]{64})$/)?.[1]
  if (!sha256) throw new Error(`Release ${version} has no checksum`)
  if (!(a.size > 0 && a.size <= MAX_BYTES)) throw new Error(`The package of release ${version} has an unexpected size`)
  const ours = 'https://github.com/Moonfin-Client/Smart-TV/releases/'
  if (!a.browser_download_url.startsWith(ours) || !d.html_url.startsWith(ours)) throw new Error(`Release ${version} has an unexpected address`)
  return { version, publishedAt: Date.parse(d.published_at), url: a.browser_download_url, sha256, notes: d.html_url }
}

const fileOf = (r: Release) => path.join(ENV.tvDir, `${TV_APP}-${r.version}.wgt`)
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

/** The app and version a package says it is. */
export function parseWidget(xml: string): { id: string; version: string } {
  return { id: xml.match(/<tizen:application\b[^>]*\bid="([^"]+)"/)?.[1] ?? '', version: xml.match(/<widget\b[^>]*\sversion="([^"]+)"/)?.[1] ?? '' }
}

async function prepare(r: Release): Promise<void> {
  const file = fileOf(r)
  fs.mkdirSync(ENV.tvDir, { recursive: true })
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === r.sha256) return
  const res = await fetchWithTimeout(r.url, {}, 180_000)
  if (!res.ok) throw new Error(`The download failed: HTTP ${res.status}`)
  const body = Buffer.from(await res.arrayBuffer())
  if (sha256(body) !== r.sha256) throw new Error("The download doesn't match its checksum")
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, body)
  const unzip = await run('unzip', ['-p', tmp, 'config.xml'], 10_000)
  if (unzip.code === null && !unzip.timedOut) throw new Error('The package could not be checked, because unzip is not installed on the Host')
  const w = parseWidget(unzip.stdout)
  if (w.id !== APP_ID || w.version !== r.version) {
    fs.rmSync(tmp)
    throw new Error(`The package is not ${TV_APP} ${r.version}`)
  }
  for (const f of fs.readdirSync(ENV.tvDir)) if (/^Moonfin-[\d.]+\.wgt$/.test(f)) fs.rmSync(path.join(ENV.tvDir, f))
  fs.renameSync(tmp, file)
  log.info(`TV App: ${TV_APP} ${r.version} is downloaded and checked`)
}

// ---------- the TV ----------

const DEV_PORT = 26101

function opens(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: ENV.tvHost, port, timeout: 3000 })
    const done = (ok: boolean) => (s.destroy(), resolve(ok))
    s.on('connect', () => done(true)).on('error', () => done(false)).on('timeout', () => done(false))
  })
}

async function power(): Promise<TvPower> {
  let d: { device?: { PowerState?: string; developerMode?: string } }
  try {
    d = await fetchJson(`http://${ENV.tvHost}:8001/api/v2/`, {}, 4000)
  } catch {
    return 'off'
  }
  // Some TVs still answer in standby.
  if (d.device?.PowerState === 'standby') return 'off'
  return (await opens(DEV_PORT)) ? 'on' : 'closed'
}

/** The app's version in the TV's list of apps, or null when it is not there. Throws when that is not a list. */
export function versionIn(list: string, id = APP_ID): string | null {
  // Each app is a block of "name =value" lines between rules, and the version comes before the id.
  if (!/app_tizen_id\s*=/.test(list)) throw new Error("the TV didn't list its apps")
  let version: string | null = null
  for (const [, key, value] of list.matchAll(/^-*(app_id|app_version|app_tizen_id)\s*=(.*?)-{5,}\s*$/gm)) {
    if (key === 'app_id') version = null
    else if (key === 'app_version') version = value
    else if (value === id) return version || null
  }
  return null
}

/** Why an install failed, in words. */
export function installProblem(out: string): string {
  if (/failed\s*\[116\]/.test(out)) return 'the TV is out of space. Delete an app on the TV, then try again.'
  if (/certificate not match/i.test(out)) return `the ${TV_APP} on the TV is signed with another certificate. Delete it there and install it by hand once.`
  if (/check certificate error|invalid certificate/i.test(out)) return "the TV didn't accept the certificate."
  if (/failed to connect|target not found|device unauthorized/i.test(out)) return "the TV refused the connection. Check that Developer mode has this server's address."
  const last = out.split('\n').map((l) => l.trim()).filter((l) => /fail|error|reason/i.test(l)).at(-1)
  return last ? last.slice(0, 200) : 'the TV gave no reason.'
}

const LIST = 'sdb connect "$1" && sdb shell 0 vd_applist'
/**
 * The certificate is kept beside the packages. The TV only updates an app that is signed with the same
 * one, and keeps its sign-in only then.
 */
const INSTALL = `
home=/home/developer; profiles=$home/tizen-studio-data/profile/profiles.xml
if [ -s /signing/author.p12 ] && [ -s /signing/profiles.xml ]; then
  cp /signing/author.p12 $home/author.p12 && cp /signing/profiles.xml $profiles || exit 1
else
  cp $home/author.p12 $profiles /signing/ && chown --reference=/signing /signing/* && chmod 600 /signing/* || exit 1
fi
cp /package.wgt /tmp/Moonfin.wgt && cd /tmp && tizen package -t wgt -s dev -- Moonfin.wgt || exit 1
sdb connect "$1" || exit 1
tizen install -n Moonfin.wgt -s "$1:${DEV_PORT}" || exit 1
echo INSTALL-DONE
sdb shell 0 vd_applist`

/**
 * Runs Samsung's tools in a container that ends by itself, even if Sentinel stops. `--mount` refuses a path that is
 * not there, where `-v` would leave a folder of root's in its place.
 */
async function tools(script: string, seconds: number, mounts: string[] = []): Promise<string> {
  if ((await run('docker', ['image', 'inspect', TOOLS], 10_000)).code !== 0) {
    log.info('TV App: downloading the install tools (2.7 GB)')
    const pull = await run('docker', ['pull', '-q', TOOLS], 20 * 60_000)
    if (pull.code !== 0) throw new Error('the install tools could not be downloaded')
  }
  const r = await run(
    'docker',
    ['run', '--rm', '--pull', 'never', '--ulimit', 'nofile=1024:65536', ...mounts.flatMap((m) => ['--mount', `type=bind,${m}`]), '--entrypoint', 'timeout', TOOLS, '-k', '5', String(seconds), 'bash', '-c', script, 'tv', ENV.tvHost],
    (seconds + 30) * 1000,
  )
  if (r.timedOut || r.code === 124 || r.code === 137) throw new Error('the TV took too long to answer')
  return `${r.stdout}\n${r.stderr}`.replace(/\r/g, '')
}

async function install(r: Release): Promise<string | null | undefined> {
  const signing = path.join(ENV.tvDir, 'signing')
  fs.mkdirSync(signing, { recursive: true, mode: 0o700 })
  const out = await tools(INSTALL, 240, [`src=${fileOf(r)},dst=/package.wgt,readonly`, `src=${signing},dst=/signing`])
  const [before, after] = out.split('INSTALL-DONE')
  if (after === undefined || !/successfully installed/i.test(before)) throw new Error(installProblem(out))
  try {
    return versionIn(after)
  } catch {
    // It is installed, so a TV that is slow to answer must not make this a failure.
    return tools(LIST, 40).then(versionIn).catch(() => undefined)
  }
}

async function playing(): Promise<string | null> {
  const [jellyfin, plex] = await Promise.all([
    ENV.jellyfinKey
      ? fetchJson<{ RemoteEndPoint?: string; NowPlayingItem?: unknown }[]>(`${ENV.jellyfinUrl}/Sessions`, { headers: { Authorization: `MediaBrowser Token="${ENV.jellyfinKey}"` } }).catch(() => [])
      : [],
    ENV.plexToken
      ? fetchJson<{ MediaContainer?: { Metadata?: { Player?: { address?: string } }[] } }>(`${ENV.plexUrl}/status/sessions`, { headers: { Accept: 'application/json', 'X-Plex-Token': ENV.plexToken } }).catch(() => null)
      : null,
  ])
  if (jellyfin.some((s) => s.NowPlayingItem && s.RemoteEndPoint?.replace(/^::ffff:/, '') === ENV.tvHost)) return 'Jellyfin'
  return plex?.MediaContainer?.Metadata?.some((s) => s.Player?.address === ENV.tvHost) ? 'Plex' : null
}

const REAL: TvIo = {
  latest: async () => parseRelease(await fetchJson<GithubRelease>(RELEASE_URL, { headers: { 'User-Agent': 'techie-server-sentinel' } }, 15_000)),
  prepare,
  power,
  installed: async () => versionIn(await tools(LIST, 40)),
  install,
  playing,
  now: Date.now,
}
