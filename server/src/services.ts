import fs from 'node:fs'
import net from 'node:net'
import { ENV } from './config.ts'
import { getSettings, recordCheck, restoreCheck, timeline, uptimePct } from './db.ts'
import { dockerGet, inspectContainer } from './docker.ts'
import { noteHomePc, type TailscaleStatus } from './homePc.ts'
import { exposureState } from './exposure.ts'
import { netdataInfo } from './netdata.ts'
import { publicCheck } from './publicCheck.ts'
import { noteSynologySpace } from './storage.ts'
import type { ServiceKind, Status, WatchedService } from './types.ts'
import { errMsg, fetchJson, fetchWithTimeout, log, run } from './util.ts'

interface CheckOutcome {
  status: Status
  detail: string
}

export type Pace = 'normal' | 'synology' | 'public'

interface ServiceDef {
  id: string
  name: string
  kind: ServiceKind
  feeds?: string
  /** Which interval it is checked on. Without one, the Service Check interval. */
  pace?: Pace
  /** False hides it, because there is nothing to watch. */
  shown?: () => boolean
  /** For a public address: the service behind it. */
  behind?: string
  /** Another service it cannot work without, so there is no point in checking it while that one is Down. */
  needs?: string
  /** False when the Operator has not set it up, so not knowing its Status is no problem. */
  configured?: boolean
  check: () => Promise<CheckOutcome>
}

export interface ServiceState {
  status: Status
  detail: string
  lastCheck: number
  /** Consecutive Down results, for the Watched Service Down rule. */
  downStreak: number
  /** How long those results span, leaving out time spent Unknown. */
  downMs: number
  /** When the current Status began. */
  since: number
}

// ---------- helpers ----------

async function unitsActive(units: string[], user = false): Promise<Record<string, string>> {
  const r = await run('systemctl', [...(user ? ['--user'] : []), 'is-active', ...units], 5000)
  const lines = r.stdout.trim().split('\n')
  return Object.fromEntries(units.map((u, i) => [u, lines[i] ?? 'unknown']))
}

async function systemdCheck(units: string[], label?: string, user = false): Promise<CheckOutcome> {
  const states = await unitsActive(units, user)
  const bad = Object.entries(states).filter(([, s]) => s !== 'active')
  if (!bad.length) return { status: 'up', detail: label ?? (units.length > 1 ? `${units.join(' and ')} active` : 'Unit active') }
  if (bad.every(([, s]) => s === 'activating' || s === 'reloading')) return { status: 'degraded', detail: bad.map(([u, s]) => `${u} ${s}`).join(', ') }
  return { status: 'down', detail: bad.map(([u, s]) => `${u} is ${s}`).join(', ') }
}

async function httpTiming(url: string, accept: (r: Response, body: string) => boolean = (r) => r.ok): Promise<{ ok: boolean; ms: number; detail: string }> {
  const t0 = performance.now()
  try {
    const r = await fetchWithTimeout(url, {}, 5000)
    const body = await r.text()
    const ms = Math.round(performance.now() - t0)
    return { ok: accept(r, body), ms, detail: `HTTP ${r.status}` }
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), detail: errMsg(e) }
  }
}

function tcpOpen(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    const done = (ok: boolean) => {
      s.destroy()
      resolve(ok)
    }
    s.setTimeout(timeoutMs, () => done(false))
    s.on('connect', () => done(true))
    s.on('error', () => done(false))
  })
}

// ---------- container restarts, tracked by start time ----------

const starts = new Map<string, Set<number>>()
export function restartsLastHour(name: string, now = Date.now()): number {
  const s = starts.get(name)
  if (!s) return 0
  let n = 0
  for (const t of s) if (now - t < 3_600_000) n++
  return n
}

function noteStart(name: string, startedAt: string): void {
  const t = Date.parse(startedAt)
  if (!Number.isFinite(t)) return
  let s = starts.get(name)
  if (!s) starts.set(name, (s = new Set()))
  s.add(t)
  for (const x of s) if (Date.now() - x > 2 * 3_600_000) s.delete(x)
}

async function containerCheck(name: string, extra?: (c: Awaited<ReturnType<typeof inspectContainer>>) => Promise<CheckOutcome | null>): Promise<CheckOutcome> {
  let c
  try {
    c = await inspectContainer(name)
  } catch (e) {
    const msg = errMsg(e)
    if (msg.includes('404')) return { status: 'down', detail: 'Container does not exist' }
    return { status: 'unknown', detail: `Docker API: ${msg}` }
  }
  noteStart(name, c.State.StartedAt)
  const restarts = restartsLastHour(name)
  if (c.State.Restarting) return { status: 'down', detail: 'Restarting' }
  if (!c.State.Running) return { status: 'down', detail: `Container ${c.State.Status}` }
  const health = c.State.Health?.Status
  if (health === 'unhealthy') {
    const out = c.State.Health?.Log?.at(-1)?.Output?.trim().split('\n')[0]?.slice(0, 120)
    return { status: 'down', detail: `Unhealthy${out ? `: ${out}` : ''}` }
  }
  if (restarts >= 3) return { status: 'degraded', detail: `Restarted ${restarts} times in the last hour` }
  if (health === 'starting') return { status: 'degraded', detail: 'Health check starting' }
  if (extra) {
    const x = await extra(c)
    if (x) return x
  }
  return { status: 'up', detail: health === 'healthy' ? 'Healthy' : 'Running' }
}

// ---------- gluetun VPN leak check ----------

export const vpn = { leak: false, exitIp: null as string | null, homeIp: null as string | null, checkedAt: 0, error: null as string | null }

function maskIp(ip: string): string {
  const p = ip.split('.')
  return p.length === 4 ? `${p[0]}.${p[1]}.x.x` : ip
}

async function gluetunExtra(c: Awaited<ReturnType<typeof inspectContainer>>): Promise<CheckOutcome | null> {
  const ip = Object.values(c.NetworkSettings.Networks)[0]?.IPAddress
  if (!ip) return { status: 'unknown', detail: 'Running, but its IP could not be found for the leak check' }
  let exit: string
  try {
    exit = (await fetchJson<{ public_ip: string }>(`http://${ip}:8000/v1/publicip/ip`, {}, 4000)).public_ip
  } catch (e) {
    vpn.error = `gluetun control API: ${errMsg(e)}`
    return { status: 'degraded', detail: `Running, but the VPN exit IP could not be read (${errMsg(e)})` }
  }
  if (!exit) return { status: 'degraded', detail: 'Running, but the VPN has no public IP yet' }
  let home: string
  try {
    home = (await (await fetchWithTimeout(ENV.ipEchoUrl, {}, 5000)).text()).trim()
  } catch (e) {
    vpn.error = `home IP lookup: ${errMsg(e)}`
    vpn.exitIp = exit
    return { status: 'up', detail: `Healthy. VPN exit ${maskIp(exit)}; leak check Unknown, home IP lookup failed` }
  }
  vpn.exitIp = exit
  vpn.homeIp = home
  vpn.checkedAt = Date.now()
  vpn.error = null
  vpn.leak = exit === home
  if (vpn.leak) return { status: 'down', detail: `IP leak: VPN exit ${maskIp(exit)} is the home IP` }
  return { status: 'up', detail: `Healthy. VPN exit ${maskIp(exit)} differs from home IP` }
}

// ---------- Network Mount (hard NFS: everything that touches it runs in a child with a timeout) ----------

async function synologyCheck(): Promise<CheckOutcome> {
  if (!ENV.nasHost || !ENV.nasMount) return { status: 'unknown', detail: 'Not configured: set SENTINEL_NAS_HOST and SENTINEL_NAS_MOUNT' }
  const timeout = getSettings().intervals.synologyTimeoutSeconds * 1000
  const ping = await run('ping', ['-c', '1', '-W', String(Math.ceil(timeout / 1000)), ENV.nasHost], timeout + 1000)
  if (ping.code !== 0) return { status: 'down', detail: 'NAS unreachable (no ping reply)' }
  if (!(await tcpOpen(ENV.nasHost, 2049, timeout))) return { status: 'down', detail: 'NAS reachable, but the NFS port is closed' }
  const t0 = performance.now()
  const st = await run('stat', ['-f', '-c', '%S %b %a', ENV.nasMount], timeout)
  const ms = Math.round(performance.now() - t0)
  if (st.timedOut) return { status: 'down', detail: `NAS reachable, NFS port open, but the mount did not answer within ${timeout / 1000} s` }
  if (st.code !== 0) return { status: 'down', detail: `statfs failed: ${st.stderr.trim().slice(0, 100)}` }
  const mounted = fs.readFileSync('/proc/mounts', 'utf8').split('\n').some((l) => l.split(' ')[1] === ENV.nasMount && l.split(' ')[2].startsWith('nfs'))
  if (!mounted) return { status: 'down', detail: 'NAS reachable, but the share is not mounted' }
  const [block, total, free] = st.stdout.trim().split(' ').map(Number)
  if (total > 0) noteSynologySpace(free * block, total * block)
  return { status: ms > 2000 ? 'degraded' : 'up', detail: `NAS reachable, NFS port open, mounted, statfs in ${ms} ms` }
}

// ---------- AMP ----------

/**
 * ampinstmgr starts AMP's instances with the Host and stops them with it. It is a unit that runs once,
 * so it says nothing about AMP afterwards, and is judged together with the container. Null when not installed.
 */
export function ampOutcome(amp: CheckOutcome, unit: string | null): CheckOutcome {
  if (amp.status === 'down' && unit === 'failed') return { status: 'down', detail: 'ampinstmgr failed, so AMP was not started' }
  if (amp.status === 'up' && unit !== null && unit !== 'active') return { status: 'degraded', detail: 'Running, but ampinstmgr is not active, so AMP may not shut down cleanly with the server' }
  return amp
}

/** A unit's ActiveState, or null when it is not installed or could not be read. */
async function unitState(unit: string): Promise<string | null> {
  const r = await run('systemctl', ['show', '-p', 'LoadState', '-p', 'ActiveState', unit], 5000)
  const p = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split('=')))
  return p.LoadState === 'loaded' ? (p.ActiveState ?? null) : null
}

// ---------- the Watched Services ----------

const container = (id: string, name = id, extra?: Parameters<typeof containerCheck>[1]): ServiceDef => ({
  id,
  name,
  kind: 'container',
  check: () => containerCheck(id, extra),
})

/** Techie Downloader lists its own problems in plain words on `/healthz`. */
export function downloaderOutcome(h: { status: string; problems: string[]; yt_dlp: string | null }): CheckOutcome {
  if (h.status !== 'ok') return { status: 'degraded', detail: h.problems.join('. ') || `Reports ${h.status}` }
  return { status: 'up', detail: `Healthy, yt-dlp ${h.yt_dlp ?? 'version not checked yet'}` }
}

/** An app as visitors reach it, through Funnel. Watched only while its exposure is approved. */
const published = (behind: string, name: string, key: string, path: string): ServiceDef => ({
  id: `${behind}-public`,
  name: `${name} (public)`,
  kind: 'public',
  pace: 'public',
  behind,
  shown: () => ENV.tailnetName.includes('.') && getSettings().approvedExposures.includes(key),
  check: () => publicCheck(key, path),
})

export const SERVICES: ServiceDef[] = [
  {
    id: 'tailscale',
    name: 'Tailscale',
    kind: 'tailscale',
    async check() {
      const r = await run('tailscale', ['status', '--json'], 5000)
      if (r.code !== 0) noteHomePc(null)
      if (r.code !== 0) return { status: 'down', detail: `tailscale status failed: ${r.stderr.trim().slice(0, 100) || 'no output'}` }
      const d = JSON.parse(r.stdout) as TailscaleStatus
      noteHomePc(d)
      const name = d.Self.DNSName.split('.')[0]
      if (d.BackendState !== 'Running') return { status: 'down', detail: `Backend is ${d.BackendState}` }
      if (!d.Self.Online) return { status: 'degraded', detail: 'Running, but not online with the coordination server' }
      return { status: 'up', detail: `Running, online as ${name}` }
    },
  },
  {
    id: 'funnel',
    name: 'Funnel',
    kind: 'tailscale',
    async check() {
      const e = exposureState()
      if (e.error) return { status: 'unknown', detail: `Could not read Funnel status: ${e.error}` }
      const unapproved = e.exposures.filter((x) => !x.approved)
      if (unapproved.length) return { status: 'degraded', detail: `${unapproved.length} public exposure${unapproved.length > 1 ? 's' : ''} not approved: ${unapproved.map((x) => x.address).join(', ')}` }
      const n = e.exposures.length
      if (!n) return { status: 'up', detail: 'Nothing is published' }
      return { status: 'up', detail: n === 1 ? '1 public exposure, approved' : `${n} public exposures, all approved` }
    },
  },
  {
    id: 'docker',
    name: 'Docker',
    kind: 'systemd',
    async check() {
      const u = await systemdCheck(['docker'])
      if (u.status !== 'up') return u
      const t0 = performance.now()
      try {
        await dockerGet('/version')
        return { status: 'up', detail: `Unit active, API answered in ${Math.round(performance.now() - t0)} ms` }
      } catch (e) {
        return { status: 'down', detail: `Unit active, but the API failed (${errMsg(e)})` }
      }
    },
  },
  published('jellyfin', 'Jellyfin', '443/jellyfin', '/jellyfin/health'),
  published('seerr', 'Seerr', '8443/', '/api/v1/status'),
  published('downloader', 'Techie Downloader', '443/downloader', '/downloader/'),
  { ...container('gluetun', 'gluetun', gluetunExtra), feeds: 'qbittorrent' },
  container('qbittorrent', 'qbittorrent', async (c) => {
    const gluetun = await inspectContainer('gluetun').catch(() => null)
    if (!gluetun?.State.Running) return { status: 'down', detail: 'Running, but gluetun is not, so it has no network' }
    return { status: 'up', detail: `${c.State.Health?.Status === 'healthy' ? 'Healthy' : 'Running'}, traffic via gluetun` }
  }),
  container('prowlarr'),
  container('flaresolverr'),
  container('sonarr'),
  container('radarr'),
  container('bazarr'),
  container('seerr'),
  container('deunhealth'),
  {
    id: 'plex',
    name: 'Plex',
    kind: 'systemd',
    async check() {
      const u = await systemdCheck(['plexmediaserver'])
      if (u.status !== 'up') return u
      const h = await httpTiming('http://127.0.0.1:32400/identity')
      return h.ok ? { status: 'up', detail: `Unit active, :32400 answered in ${h.ms} ms` } : { status: 'degraded', detail: `Unit active, but :32400 failed (${h.detail})` }
    },
  },
  {
    id: 'jellyfin',
    name: 'Jellyfin',
    kind: 'systemd',
    async check() {
      const u = await systemdCheck(['jellyfin'])
      if (u.status !== 'up') return u
      const h = await httpTiming('http://127.0.0.1:8096/health', (r, b) => r.ok && b.trim() === 'Healthy')
      return h.ok ? { status: 'up', detail: `Unit active, :8096 answered in ${h.ms} ms` } : { status: 'degraded', detail: `Unit active, but /health failed (${h.detail})` }
    },
  },
  {
    id: 'downloader',
    name: 'Techie Downloader',
    kind: 'container',
    check: () =>
      containerCheck('techie-downloader', async () => {
        try {
          return downloaderOutcome(await fetchJson(ENV.downloaderHealthz, {}, 4000))
        } catch (e) {
          return { status: 'down', detail: `Container running, but /healthz did not answer (${errMsg(e)})` }
        }
      }),
  },
  {
    id: 'downloader-library',
    name: 'Techie Downloader library',
    kind: 'container',
    needs: 'synology',
    check: () => containerCheck('techie-downloader-library'),
  },
  {
    id: 'amp',
    name: 'AMP',
    kind: 'container',
    async check() {
      const [amp, unit] = await Promise.all([
        containerCheck('AMP_AIVServer01', async () => {
          const h = await httpTiming('http://127.0.0.1:8080/')
          return h.ok ? { status: 'up', detail: `Container up, panel answered in ${h.ms} ms` } : { status: 'degraded', detail: `Container up, but the panel failed (${h.detail})` }
        }),
        unitState('ampinstmgr'),
      ])
      return ampOutcome(amp, unit)
    },
  },
  { id: 'playit', name: 'playit', kind: 'systemd', check: () => systemdCheck(['playit']) },
  {
    id: 'amp-isolation',
    name: 'AMP isolation',
    kind: 'systemd',
    // An optional firewall of the Operator's own, which keeps AMP away from programs on the Host.
    shown: () => fs.existsSync('/etc/systemd/system/amp-isolation.service'),
    check: () => systemdCheck(['amp-isolation']),
  },
  { id: 'samba', name: 'Samba', kind: 'systemd', check: () => systemdCheck(['smbd', 'nmbd']) },
  {
    id: 'netdata',
    name: 'Netdata',
    kind: 'systemd',
    async check() {
      const u = await systemdCheck(['netdata'])
      if (u.status !== 'up') return u
      const t0 = performance.now()
      try {
        await netdataInfo()
        return { status: 'up', detail: `Unit active, API answered in ${Math.round(performance.now() - t0)} ms` }
      } catch (e) {
        return { status: 'degraded', detail: `Unit active, but the API failed (${errMsg(e)})` }
      }
    },
  },
  { id: 'smartd', name: 'smartd', kind: 'systemd', check: () => systemdCheck(['smartmontools']) },
  {
    id: 'thistechie',
    name: 'ThisTechie AI',
    kind: 'bot',
    async check() {
      // A user unit of the Operator's account, like Sentinel itself.
      const u = await systemdCheck(['thistechie-ai'], undefined, true)
      if (u.status !== 'up') return u
      try {
        const r = await fetchWithTimeout(ENV.thistechieHealthz, {}, 4000)
        if (r.status === 404) return { status: 'up', detail: 'Unit active. /healthz not available yet; restart the bot to enable it.' }
        const h = (await r.json()) as { status: string; outage: { started_at: number } | null; latency_ms: number | null }
        if (h.status === 'outage' && h.outage) {
          const mins = Math.round((Date.now() / 1000 - h.outage.started_at) / 60)
          return { status: 'degraded', detail: `Classifier Outage open for ${mins} min. The bot is reporting this itself.` }
        }
        if (h.status === 'disconnected') return { status: 'down', detail: 'Process running, but disconnected from Discord' }
        return { status: 'up', detail: `Connected to Discord${h.latency_ms !== null ? `, ${h.latency_ms} ms gateway latency` : ''}` }
      } catch (e) {
        return { status: 'down', detail: `Unit active, but /healthz did not answer (${errMsg(e)})` }
      }
    },
  },
  { id: 'synology', name: 'Synology video', kind: 'mount', pace: 'synology', configured: !!(ENV.nasHost && ENV.nasMount), check: synologyCheck },
]

// ---------- runner ----------

export const state = new Map<string, ServiceState>()
const listeners = new Set<(id: string, prev: ServiceState | undefined, next: ServiceState) => void>()
export function onServiceChange(f: (id: string, prev: ServiceState | undefined, next: ServiceState) => void): void {
  listeners.add(f)
}

for (const s of SERVICES) {
  const last = restoreCheck(s.id)
  if (last) state.set(s.id, { status: last.status, detail: last.detail, lastCheck: last.ts, downStreak: last.downStreak, downMs: last.downMs, since: last.since })
}

/** The services being watched, leaving out public addresses that are not approved. */
export const shownServices = () => SERVICES.filter((d) => d.shown?.() !== false)

/** What makes checking a service pointless, because it has an Alert of its own. */
export function blockedBy(d: ServiceDef): string | null {
  // Without Docker no container can be checked.
  if (d.kind === 'container' && state.get('docker')?.status === 'down') return 'Docker'
  if (d.needs && state.get(d.needs)?.status === 'down') return SERVICES.find((s) => s.id === d.needs)!.name
  if (!d.behind) return null
  if (state.get(d.behind)?.status === 'down') return SERVICES.find((s) => s.id === d.behind)!.name
  return ['down', 'degraded'].includes(state.get('tailscale')?.status ?? '') ? 'Tailscale' : null
}

async function runOne(def: ServiceDef): Promise<void> {
  let out: CheckOutcome
  let timer: NodeJS.Timeout | undefined
  try {
    out = await Promise.race([
      // Unknown leaves the count of failed checks alone, so the service is judged afresh afterwards.
      (def.behind || def.needs) && blockedBy(def) ? { status: 'unknown' as const, detail: `Not checked, because ${blockedBy(def)} has a problem` } : def.check(),
      new Promise<CheckOutcome>((r) => (timer = setTimeout(() => r({ status: 'unknown', detail: 'Service Check timed out' }), 20_000))),
    ])
  } catch (e) {
    out = { status: 'unknown', detail: `Service Check failed: ${errMsg(e)}` }
  } finally {
    clearTimeout(timer)
  }
  const now = Date.now()
  const prev = state.get(def.id)
  const next: ServiceState = {
    status: out.status,
    detail: out.detail,
    lastCheck: now,
    downMs: out.status === 'up' || out.status === 'degraded' ? 0 : (prev?.downMs ?? 0) + (out.status === 'down' && prev?.status === 'down' ? now - prev.lastCheck : 0),
    downStreak: out.status === 'down' ? (prev?.downStreak ?? 0) + 1 : out.status === 'unknown' ? (prev?.downStreak ?? 0) : 0,
    since: prev && prev.status === out.status ? prev.since : now,
  }
  state.set(def.id, next)
  recordCheck(def.id, now, out.status, out.detail)
  if (prev?.status !== next.status) log.info(`${def.name}: ${prev?.status ?? 'new'} -> ${next.status} (${next.detail})`)
  for (const f of listeners) f(def.id, prev, next)
}

export async function runChecks(pace: Pace): Promise<void> {
  await Promise.all(shownServices().filter((s) => (s.pace ?? 'normal') === pace).map(runOne))
}

export function servicesView(): WatchedService[] {
  const settings = getSettings()
  return shownServices().map((d) => {
    const s = state.get(d.id)
    return {
      id: d.id,
      name: d.name,
      kind: d.kind,
      status: s?.status ?? 'unknown',
      detail: s?.detail ?? 'Not checked yet',
      lastCheck: s?.lastCheck ?? null,
      uptime30d: uptimePct(d.id, 30),
      critical: settings.services[d.id]?.critical ?? false,
      feeds: d.feeds,
      timeline: timeline(d.id),
    }
  })
}
