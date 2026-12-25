import fs from 'node:fs'
import os from 'node:os'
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

/** When each package first had a Security Update waiting, so "pending for N hours" survives restarts. */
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

/**
 * When the wait for a reboot began. Every package that needs one rewrites the marker file, so its
 * time alone would keep starting the wait again.
 */
export function firstMarked(stored: number | null, marker: number | null, bootedAt: number): number | null {
  if (marker === null) return null
  return stored !== null && stored >= bootedAt ? Math.min(stored, marker) : marker
}

let rebootSince = kvGet<number | null>('updates.rebootSince')
export function rebootRequiredSince(): number | null {
  let marker: number | null = null
  try {
    marker = fs.statSync('/var/run/reboot-required').mtimeMs
  } catch {}
  const since = firstMarked(rebootSince, marker, Date.now() - os.uptime() * 1000)
  if (since !== rebootSince) kvSet('updates.rebootSince', (rebootSince = since))
  return since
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

export function parseRef(ref: string): { registry: string; repo: string; tag: string } {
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
    registry = first === 'docker.io' ? registry : first
    rest = rest.slice(first.length + 1)
    if (first === 'docker.io' && !rest.includes('/')) rest = `library/${rest}`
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

interface Repo {
  registry: string
  repo: string
  token?: string
}

/** One lost connection should not hide an update until the next day's check. */
export async function twice<T>(f: () => Promise<T>, waitMs = 2000): Promise<T> {
  try {
    return await f()
  } catch {
    await new Promise((r) => setTimeout(r, waitMs))
    return f()
  }
}

/** Asks a registry, signing in anonymously when it wants a token. */
async function registryGet(r: Repo, path: string, method = 'GET'): Promise<Response> {
  const url = path.startsWith('https://') ? path : `https://${r.registry}/v2/${r.repo}/${path}`
  const ask = () => twice(() => fetchWithTimeout(url, { method, headers: { Accept: MANIFEST_TYPES, ...(r.token ? { Authorization: `Bearer ${r.token}` } : {}) } }, 15_000))
  let res = await ask()
  if (res.status === 401 && !r.token) {
    const params = Object.fromEntries([...(res.headers.get('www-authenticate') ?? '').matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))
    if (!params.realm) throw new Error(`${r.registry}: no auth realm`)
    const q = new URLSearchParams({ service: params.service ?? '', scope: params.scope ?? `repository:${r.repo}:pull` })
    const tok = await twice(() => fetchJson<{ token?: string; access_token?: string }>(`${params.realm}?${q}`, {}, 10_000))
    r.token = tok.token ?? tok.access_token
    res = await ask()
  }
  if (!res.ok) throw new Error(`${r.registry}/${r.repo}: HTTP ${res.status}`)
  return res
}

async function remoteDigest(r: Repo, tag: string): Promise<string> {
  const d = (await registryGet(r, `manifests/${tag}`, 'HEAD')).headers.get('docker-content-digest')
  if (!d) throw new Error(`${r.registry}/${r.repo}:${tag}: no digest`)
  return d
}

/** Tags written like `tag` but with higher numbers, highest first: 5.3.0 finds 5.3.1, and v3 finds v4. */
export function newerTags(tag: string, all: string[]): string[] {
  if (!/\d/.test(tag)) return []
  const shape = new RegExp(`^${tag.replace(/[^\w]/g, '\\$&').replace(/\d+/g, '\\d+')}$`)
  const numbers = (t: string) => (t.match(/\d+/g) ?? []).map(Number)
  const compare = (a: string, b: string) => {
    const [x, y] = [numbers(a), numbers(b)]
    const i = x.findIndex((n, k) => n !== y[k])
    return i < 0 ? 0 : x[i] - y[i]
  }
  return all.filter((t) => shape.test(t) && compare(t, tag) > 0).sort((a, b) => compare(b, a))
}

async function allTags(r: Repo): Promise<string[]> {
  const tags: string[] = []
  let path: string | null = 'tags/list?n=1000'
  // Some images have over 16,000 tags. The limit only stops a registry that never ends its list.
  for (let page = 0; path && page < 60; page++) {
    const res: Response = await registryGet(r, path)
    tags.push(...(((await res.json()) as { tags?: string[] | null }).tags ?? []))
    const next = res.headers.get('link')?.match(/<([^>]+)>;\s*rel="?next/)?.[1]
    const url: URL | null = next ? new URL(next, `https://${r.registry}`) : null
    path = url && url.protocol === 'https:' && url.hostname === r.registry ? url.href : null
  }
  return tags
}

interface Manifest {
  manifests?: { digest: string; platform?: { architecture?: string; os?: string } }[]
  config?: { digest: string }
}

async function builtAt(r: Repo, tag: string): Promise<number> {
  let m = (await (await registryGet(r, `manifests/${tag}`)).json()) as Manifest
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  const mine = m.manifests?.find((x) => x.platform?.os === 'linux' && x.platform.architecture === arch)
  if (mine) m = (await (await registryGet(r, `manifests/${mine.digest}`)).json()) as Manifest
  if (!m.config) return NaN
  return Date.parse(((await (await registryGet(r, `blobs/${m.config.digest}`)).json()) as { created?: string }).created ?? '')
}

/**
 * The newest version of an image, or null when it is the one in use. Some repositories keep tags from an
 * old numbering, such as 20.04.1 beside 5.3.0, so a newer version must also have been built later.
 */
async function newerImage(r: Repo, tag: string, installedBuilt: number): Promise<string | null> {
  if (!/\d/.test(tag)) return null
  for (const t of newerTags(tag, await allTags(r)).slice(0, 8)) if ((await builtAt(r, t)) > installedBuilt) return t
  return null
}

async function checkContainers(): Promise<PendingUpdate[]> {
  const containers = (await listContainers()).filter((c) => c.State === 'running')
  const ups: PendingUpdate[] = []
  const errors: string[] = []
  const seen = new Map<string, { rebuilt: boolean; newer: string | null }>()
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
      let found = seen.get(key)
      if (!found) {
        const r: Repo = { registry, repo }
        const remote = await remoteDigest(r, tag)
        found = { rebuilt: !(img.RepoDigests ?? []).some((d) => d.endsWith(remote)), newer: null }
        try {
          found.newer = await newerImage(r, tag, Date.parse(img.Created ?? ''))
        } catch (e) {
          // A rebuilt image is still worth reporting when the list of versions cannot be read.
          errors.push(`${name}: newer versions: ${errMsg(e)}`)
        }
        seen.set(key, found)
      }
      const compose = composeInfo(name, ins, inspected)
      if (found.newer) ups.push({ source: 'container', name, from: tag, to: found.newer, newTag: true, compose })
      else if (found.rebuilt) ups.push({ source: 'container', name, from: tag, to: `rebuilt ${tag} image`, compose })
    } catch (e) {
      errors.push(`${name}: ${errMsg(e)}`)
    }
  }
  if (errors.length) log.warn('container image checks:', errors.join('; '))
  if (errors.length >= containers.length && containers.length && !ups.length) throw new Error(errors[0])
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

/**
 * Remembers when each package first had a Security Update waiting. The version is left out: a second
 * update before the first is installed does not make the package any less overdue.
 */
export function noteSecurity(seen: Record<string, number>, source: string, updates: PendingUpdate[], now: number): void {
  const waiting = new Set(updates.filter((u) => u.security).map((u) => `${source}:${u.name}`))
  for (const [k, at] of Object.entries(seen)) {
    if (!k.startsWith(`${source}:`) || waiting.has(k)) continue
    // Until December 2026 the version was part of the key.
    const name = [...waiting].find((w) => k.startsWith(`${w}:`))
    if (name) seen[name] = Math.min(seen[name] ?? at, at)
    delete seen[k]
  }
  for (const k of waiting) seen[k] ??= now
}

const checking = new Map<SourceId, Promise<void>>()
/** Checks one source. A call while it is already being checked waits for that check. */
export function checkSource(id: SourceId): Promise<void> {
  let p = checking.get(id)
  if (!p) checking.set(id, (p = runCheck(id).finally(() => checking.delete(id))))
  return p
}

const FRESH_MS = 30 * 60_000
/** Whether what is known about waiting Security Updates is recent. If not, checks again in the background. */
export function confirmSecurity(now = Date.now()): boolean {
  const stale = (Object.keys(NAMES) as SourceId[]).filter((id) => Object.keys(firstSeen).some((k) => k.startsWith(`${id}:`)) && now - (results.get(id)!.lastChecked ?? 0) > FRESH_MS)
  for (const id of stale) void checkSource(id)
  return !stale.length
}

async function runCheck(id: SourceId): Promise<void> {
  const prev = results.get(id)!
  try {
    const updates = await CHECKERS[id]()
    const now = Date.now()
    results.set(id, { updates, lastChecked: now, error: null })
    db.prepare('INSERT INTO update_snapshots (ts, source, json) VALUES (?, ?, ?)').run(now, id, JSON.stringify(updates))
    noteSecurity(firstSeen, id, updates, now)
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
