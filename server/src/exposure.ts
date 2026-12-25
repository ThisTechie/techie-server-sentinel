import { ENV } from './config.ts'
import { getSettings } from './db.ts'
import type { Exposure } from './types.ts'
import { log, run } from './util.ts'

interface ServeStatus {
  TCP?: Record<string, { HTTPS?: boolean; TCPForward?: string }>
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }>
  AllowFunnel?: Record<string, boolean>
}

const KNOWN_TARGETS: Record<string, string> = {
  '8096': 'Jellyfin',
  '5055': 'Seerr',
  '8787': 'ThisTechie AI dashboard',
  '8090': 'Techie Downloader',
  [String(ENV.port)]: 'Sentinel',
}

function serves(target: string | undefined): string {
  if (!target) return 'static content'
  if (ENV.socket && target === `unix:${ENV.socket}`) return 'Sentinel'
  if (target === 'unix:/run/techie-sentinel-gate.sock') return 'The Gate, for paired phones'
  const port = target.match(/:(\d+)/)?.[1]
  return (port && KNOWN_TARGETS[port]) || target
}

/** Approved Exposures are keyed `<port><path>`, e.g. `443/jellyfin` or `8443/`. */
export function exposureKey(port: string, path: string): string {
  return `${port}${path.startsWith('/') ? path : `/${path}`}`
}

let current: { exposures: Exposure[]; selfExposed: boolean; error: string | null; checkedAt: number } = {
  exposures: [],
  selfExposed: false,
  error: null,
  checkedAt: 0,
}

export function exposureState() {
  return current
}

export function parseServeStatus(st: ServeStatus, approved: string[], dashboardPort: number): { exposures: Exposure[]; selfExposed: boolean } {
  const exposures: Exposure[] = []
  let selfExposed = false
  for (const [hostPort, on] of Object.entries(st.AllowFunnel ?? {})) {
    if (!on) continue
    const port = hostPort.split(':').pop() ?? ''
    if (Number(port) === dashboardPort) selfExposed = true
    const handlers = st.Web?.[hostPort]?.Handlers
    if (handlers) {
      for (const [path, h] of Object.entries(handlers)) {
        const key = exposureKey(port, path)
        exposures.push({ address: key, serves: serves(h.Proxy), approved: Number(port) !== dashboardPort && approved.includes(key) })
      }
    } else {
      const key = exposureKey(port, '/')
      exposures.push({ address: key, serves: serves(st.TCP?.[port]?.TCPForward), approved: Number(port) !== dashboardPort && approved.includes(key) })
    }
  }
  return { exposures, selfExposed }
}

export async function checkExposure(): Promise<void> {
  const r = await run('tailscale', ['serve', 'status', '--json'], 8000)
  if (r.code !== 0) {
    current = { ...current, error: r.stderr.trim().slice(0, 120) || 'tailscale serve status failed', checkedAt: Date.now() }
    return
  }
  try {
    const parsed = parseServeStatus(JSON.parse(r.stdout || '{}') as ServeStatus, getSettings().approvedExposures, ENV.dashboardPort)
    if (parsed.selfExposed && !current.selfExposed) log.error(`Dashboard port :${ENV.dashboardPort} is funnelled to the internet. Refusing to serve the Dashboard.`)
    current = { ...parsed, error: null, checkedAt: Date.now() }
  } catch (e) {
    current = { ...current, error: `unreadable status: ${String(e)}`, checkedAt: Date.now() }
  }
}
