import { spawn } from 'node:child_process'

export const log = {
  info: (...a: unknown[]) => console.log(new Date().toISOString(), 'INFO', ...a),
  warn: (...a: unknown[]) => console.warn(new Date().toISOString(), 'WARN', ...a),
  error: (...a: unknown[]) => console.error(new Date().toISOString(), 'ERROR', ...a),
}

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/**
 * Runs a command in a child process and gives up after `timeoutMs`. The child is killed
 * but never awaited past the timeout: a process stuck in uninterruptible sleep on the hard
 * NFS mount cannot be reaped, and must not hold up Sentinel.
 */
export function run(cmd: string, args: string[], timeoutMs = 30_000): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (r: RunResult) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(r)
      }
    }
    let child
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: String(e), timedOut: false })
      return
    }
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (e) => done({ code: null, stdout, stderr: stderr + String(e), timedOut: false }))
    child.on('close', (code) => done({ code, stdout, stderr, timedOut: false }))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      done({ code: null, stdout, stderr, timedOut: true })
    }, timeoutMs)
  })
}

export async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 5000): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
}

export async function fetchJson<T = unknown>(url: string, init: RequestInit = {}, timeoutMs = 5000): Promise<T> {
  const r = await fetchWithTimeout(url, init, timeoutMs)
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`)
  return (await r.json()) as T
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function errMsg(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === 'TimeoutError') return 'timed out'
    const cause = (e as { cause?: { code?: string } }).cause
    if (cause?.code) return cause.code
    return e.message
  }
  return String(e)
}

/** When each job last finished without an error. */
export const lastDone = new Map<string, number>()

export function every(ms: () => number, fn: () => Promise<void> | void, name: string, initialDelayMs = 0): { stop(): void } {
  let timer: NodeJS.Timeout
  let stopped = false
  const tick = async () => {
    try {
      await fn()
      lastDone.set(name, Date.now())
    } catch (e) {
      log.error(`${name} failed:`, e)
    }
    if (!stopped) timer = setTimeout(tick, ms())
  }
  timer = setTimeout(tick, initialDelayMs)
  return {
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}

export function fmtDuration(ms: number): string {
  const m = Math.floor(ms / 60000)
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  const mm = m % 60
  if (d) return `${d} d ${h} h`
  if (h) return `${h} h ${mm} min`
  return `${mm} min`
}
