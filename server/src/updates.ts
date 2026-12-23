import fs from 'node:fs'
import { db, getSettings, kvGet, kvSet } from './db.ts'
import { inspectContainer, inspectImage, listContainers, type DockerInspect } from './docker.ts'
import { howToAll, howToFor } from './howto.ts'
import { netdataInfo } from './netdata.ts'
import type { PendingUpdate, UpdateSourceState } from './types.ts'
import { errMsg, fetchJson, fetchWithTimeout, log, run } from './util.ts'

type SourceId = 'apt' | 'firmware' | 'snap' | 'container' | 'tailscale' | 'netdata'

const NAMES: Record<SourceId, string> = {
  apt: 'apt',
  firmware: 'Firmware',
  snap: 'Snap',
  container: 'Container images',
  tailscale: 'Tailscale',
  netdata: 'Netdata',
}

interface SourceResult {
  updates: PendingUpdate[]
  lastChecked: number | null
  error: string | null
}

const results = new Map<SourceId, SourceResult>(
  (Object.keys(NAMES) as SourceId[]).map((id) => [id, kvGet<SourceResult>(`updates.${id}`) ?? { updates: [], lastChecked: null, error: null }]),
)

/** When each Security Update was first seen, so "pending for N hours" survives restarts. */
const firstSeen: Record<string, number> = kvGet<Record<string, number>>('updates.firstSeen') ?? {}

// ---------- apt ----------

export function parseAptSimulation(out: string): PendingUpdate[] {
  const ups: PendingUpdate[] = []
  for (const line of out.split('\n')) {
    const m = line.match(/^Inst (\S+) (?:\[([^\]]+)\] )?\((\S+) ([^[]+?)(?: \[[^\]]+\])?\)/)
    if (!m) continue
    const origins = m[4]
    ups.push({ source: 'apt', name: m[1], from: m[2] ?? '(new)', to: m[3], security: /-security/.test(origins) })
  }
  return ups
}

async function checkApt(): Promise<PendingUpdate[]> {
  const r = await run('apt-get', ['-s', '-o', 'Debug::NoLocking=1', 'dist-upgrade'], 120_000)
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').at(-1) || `apt-get exited ${r.code}`)
  return parseAptSimulation(r.stdout)
}

export function rebootRequiredSince(): number | null {
  try {
    return fs.statSync('/var/run/reboot-required').mtimeMs
  } catch {
    return null
  }
}

// ---------- firmware ----------

async function checkFirmware(): Promise<PendingUpdate[]> {
  const r = await run('fwupdmgr', ['get-updates', '--json'], 120_000)
  if (!r.stdout.trim()) {
    if (r.code === 2) return []
    throw new Error(r.stderr.trim().split('\n').at(-1) || `fwupdmgr exited ${r.code}`)
  }
  const d = JSON.parse(r.stdout) as { Devices?: { DeviceId?: string; Name: string; Version?: string; Releases?: { Version: string; Urgency?: string }[] }[] }
  return (d.Devices ?? [])
    .filter((x) => x.Releases?.length)
    .map((x) => ({
      source: 'firmware',
      name: x.Name,
      deviceId: x.DeviceId,
      from: x.Version ?? '?',
      to: x.Releases![0].Version,
      security: x.Releases![0].Urgency === 'high' || x.Releases![0].Urgency === 'critical',
    }))
}

// ---------- snap ----------

async function checkSnap(): Promise<PendingUpdate[]> {
  const [refresh, list] = await Promise.all([run('snap', ['refresh', '--list'], 60_000), run('snap', ['list'], 30_000)])
  const text = refresh.stdout + refresh.stderr
  if (/All snaps up to date/i.test(text)) return []
  if (refresh.code !== 0) throw new Error(text.trim().split('\n').at(-1) || `snap exited ${refresh.code}`)
  const installed = new Map(
    list.stdout
      .trim()
      .split('\n')
      .slice(1)
      .map((l) => l.split(/\s+/))
      .map((f) => [f[0], f[1]] as const),
  )
  return refresh.stdout
    .trim()
    .split('\n')
    .slice(1)
    .map((l) => l.split(/\s+/))
    .filter((f) => f[0])
    .map((f) => ({ source: 'snap', name: f[0], from: installed.get(f[0]) ?? '?', to: f[1] }))
}

// ---------- container images: compare the local digest with the registry's for the same tag ----------

function parseRef(ref: string): { registry: string; repo: string; tag: string } {
  let rest = ref.split('@')[0]
  let tag = 'latest'
  const lastColon = rest.lastIndexOf(':')
  if (lastColon > rest.lastIndexOf('/')) {
    tag = rest.slice(lastColon + 1)
    rest = rest.slice(0, lastColon)
  }
  const first = rest.split('/')[0]
  let registry = 'registry-1.docker.io'
  if (rest.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    registry = first
    rest = rest.slice(first.length + 1)
  } else if (!rest.includes('/')) {
    rest = `library/${rest}`
  }
  return { registry, repo: rest, tag }
}

const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
].join(', ')

async function remoteDigest(registry: string, repo: string, tag: string): Promise<string> {
  const url = `https://${registry}/v2/${repo}/manifests/${tag}`
  let r = await fetchWithTimeout(url, { method: 'HEAD', headers: { Accept: MANIFEST_TYPES } }, 10_000)
  if (r.status === 401) {
    const challenge = r.headers.get('www-authenticate') ?? ''
    const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))
    if (!params.realm) throw new Error(`${registry}: no auth realm`)
    const q = new URLSearchParams({ service: params.service ?? '', scope: params.scope ?? `repository:${repo}:pull` })
    const tok = await fetchJson<{ token?: string; access_token?: string }>(`${params.realm}?${q}`, {}, 10_000)
    r = await fetchWithTimeout(url, { method: 'HEAD', headers: { Accept: MANIFEST_TYPES, Authorization: `Bearer ${tok.token ?? tok.access_token}` } }, 10_000)
  }
  if (!r.ok) throw new Error(`${registry}/${repo}:${tag}: HTTP ${r.status}`)
  const d = r.headers.get('docker-content-digest')
  if (!d) throw new Error(`${registry}/${repo}:${tag}: no digest`)
  return d
}

async function checkContainers(): Promise<PendingUpdate[]> {
  const containers = (await listContainers()).filter((c) => c.State === 'running')
  const ups: PendingUpdate[] = []
  const errors: string[] = []
  const seen = new Map<string, boolean>()
  const inspected = new Map<string, DockerInspect>()
  for (const c of containers) {
    const name = c.Names[0].replace(/^\//, '')
    try {
      inspected.set(name, await inspectContainer(name))
    } catch (e) {
      errors.push(`${name}: ${errMsg(e)}`)
    }
  }
  for (const [name, ins] of inspected) {
    try {
      const ref = ins.Config.Image
      if (ref.includes('@sha256:')) continue
      const img = await inspectImage(ins.Image)
      // Compose labels the images it builds; those exist only on this Host, not in a registry.
      if (img.Config?.Labels?.['com.docker.compose.project']) continue
      const { registry, repo, tag } = parseRef(ref)
      const key = `${registry}/${repo}:${tag}`
      let newer = seen.get(key)
      if (newer === undefined) {
        const remote = await remoteDigest(registry, repo, tag)
        newer = !(img.RepoDigests ?? []).some((d) => d.endsWith(remote))
        seen.set(key, newer)
      }
      if (newer) ups.push({ source: 'container', name, from: tag, to: `rebuilt ${tag} image`, compose: composeInfo(name, ins, inspected) })
    } catch (e) {
      errors.push(`${name}: ${errMsg(e)}`)
    }
  }
  if (errors.length) log.warn('container image checks:', errors.join('; '))
  if (errors.length === containers.length && containers.length) throw new Error(errors[0])
  return ups
}

/** Compose project folder and service, plus Compose services that use this container's network. */
function composeInfo(name: string, ins: DockerInspect, all: Map<string, DockerInspect>): PendingUpdate['compose'] {
  const labels = ins.Config.Labels ?? {}
  const dir = labels['com.docker.compose.project.working_dir']
  const service = labels['com.docker.compose.service']
  if (!dir || !service) return undefined
  const modes = new Set([`container:${ins.Id}`, `container:${name}`])
  const dependents = [...all.values()]
    .filter((o) => modes.has(o.HostConfig?.NetworkMode ?? '') && o.Config.Labels?.['com.docker.compose.project.working_dir'] === dir)
    .map((o) => o.Config.Labels?.['com.docker.compose.service'])
    .filter((x): x is string => !!x)
  return { dir, service, dependents }
}

// ---------- Tailscale and Netdata ----------

export function newerVersion(installed: string, latest: string): boolean {
  const p = (v: string) => v.replace(/^v/, '').split(/[-+]/)[0].split('.').map(Number)
  const a = p(installed)
  const b = p(latest)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((b[i] ?? 0) > (a[i] ?? 0)) return true
    if ((b[i] ?? 0) < (a[i] ?? 0)) return false
  }
  return false
}

async function checkTailscale(): Promise<PendingUpdate[]> {
  const v = (await run('tailscale', ['version'], 5000)).stdout.split('\n')[0].trim()
  const latest = (await fetchJson<{ Version: string }>('https://pkgs.tailscale.com/stable/?mode=json', {}, 10_000)).Version
  if (!newerVersion(v, latest)) return []
  const dpkg = await run('dpkg-query', ['-W', '-f=${Status}', 'tailscale'], 5000)
  const installedBy = dpkg.code === 0 && dpkg.stdout.includes('installed') ? 'apt' : 'tailscale-update'
  return [{ source: 'tailscale', name: 'tailscale', from: v, to: latest, installedBy }]
}

async function checkNetdata(): Promise<PendingUpdate[]> {
  const v = (await netdataInfo()).version
  const latest = (await fetchJson<{ tag_name: string }>('https://api.github.com/repos/netdata/netdata/releases/latest', { headers: { 'User-Agent': 'techie-server-sentinel' } }, 10_000)).tag_name
  if (!newerVersion(v, latest)) return []
  return [{ source: 'netdata', name: 'netdata', from: v.replace(/^v/, ''), to: latest.replace(/^v/, ''), installedBy: netdataInstall() }]
}

/** Netdata records how it was installed in .install-type. Packages (binpkg-*) come from apt; static installs use its updater. */
function netdataInstall(): PendingUpdate['installedBy'] {
  for (const f of ['/etc/netdata/.install-type', '/opt/netdata/etc/netdata/.install-type']) {
    let text: string
    try {
      text = fs.readFileSync(f, 'utf8')
    } catch {
      continue
    }
    const t = text.match(/INSTALL_TYPE='?([\w-]+)/)?.[1] ?? ''
    if (t.startsWith('binpkg-deb')) return 'apt'
    if (t === 'kickstart-static' || t === 'manual-static') return 'netdata-updater'
    return 'unknown'
  }
  return 'unknown'
}

// ---------- runner ----------

const CHECKERS: Record<SourceId, () => Promise<PendingUpdate[]>> = {
  apt: checkApt,
  firmware: checkFirmware,
  snap: checkSnap,
  container: checkContainers,
  tailscale: checkTailscale,
  netdata: checkNetdata,
}

export async function checkSource(id: SourceId): Promise<void> {
  const prev = results.get(id)!
  try {
    const updates = await CHECKERS[id]()
    const now = Date.now()
    results.set(id, { updates, lastChecked: now, error: null })
    db.prepare('INSERT INTO update_snapshots (ts, source, json) VALUES (?, ?, ?)').run(now, id, JSON.stringify(updates))
    for (const u of updates) if (u.security) firstSeen[`${u.source}:${u.name}:${u.to}`] ??= now
    for (const k of Object.keys(firstSeen)) if (k.startsWith(`${id}:`) && !updates.some((u) => `${u.source}:${u.name}:${u.to}` === k)) delete firstSeen[k]
    kvSet('updates.firstSeen', firstSeen)
  } catch (e) {
    results.set(id, { ...prev, lastChecked: Date.now(), error: errMsg(e) })
    log.warn(`update check ${id} failed:`, errMsg(e))
  }
  kvSet(`updates.${id}`, results.get(id))
}

/** Checks each source whose interval has elapsed. */
export async function checkDueSources(force = false): Promise<void> {
  const iv = getSettings().intervals
  for (const id of Object.keys(NAMES) as SourceId[]) {
    const hours = id === 'apt' ? iv.aptHours : iv.otherUpdatesHours
    const last = results.get(id)!.lastChecked ?? 0
    if (force || Date.now() - last >= hours * 3_600_000) await checkSource(id)
  }
}

export function updatesView(): { updates: PendingUpdate[]; sources: UpdateSourceState[] } {
  const sources: UpdateSourceState[] = []
  const updates: PendingUpdate[] = []
  for (const [id, r] of results) {
    sources.push({ id, name: NAMES[id], lastChecked: r.lastChecked, error: r.error, howToAll: howToAll(id, r.updates) })
    updates.push(...r.updates.map((u) => ({ ...u, howTo: howToFor(u) })))
  }
  return { updates, sources }
}

/** When the oldest still-pending Security Update was first seen. */
export function oldestSecuritySince(): number | null {
  const ts = Object.values(firstSeen)
  return ts.length ? Math.min(...ts) : null
}
