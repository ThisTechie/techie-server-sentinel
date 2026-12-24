// Whether a published app answers from the internet. The request leaves the Host and comes back in through
// Tailscale's public Funnel servers, as a visitor's would (docs/spec.md §4).
import { Resolver } from 'node:dns/promises'
import https from 'node:https'
import type { TLSSocket } from 'node:tls'
import { ENV } from './config.ts'
import { exposureState } from './exposure.ts'
import type { Status } from './types.ts'
import { errMsg } from './util.ts'

type Outcome = { status: Status; detail: string }
export interface Answer {
  code: number
  ms: number
  certExpires: number
}
/** Fetches from one public address. Throws when it does not answer. */
export type Ask = (ip: string, port: number, path: string) => Promise<Answer>
export type Lookup = () => Promise<string[]>

const DAY = 86_400_000

// The Host's own resolver answers with the tailnet address, which would skip the internet altogether.
const resolver = new Resolver({ timeout: 3000, tries: 2 })
resolver.setServers([ENV.publicDns])
let cached: { ips: string[]; at: number } | null = null
const lookup: Lookup = async () => {
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.ips
  cached = { ips: await resolver.resolve4(ENV.tailnetName), at: Date.now() }
  return cached.ips
}

const ask: Ask = (ip, port, path) =>
  new Promise((resolve, reject) => {
    const t0 = performance.now()
    const host = port === 443 ? ENV.tailnetName : `${ENV.tailnetName}:${port}`
    const req = https.get({ host: ip, port, path, servername: ENV.tailnetName, headers: { Host: host }, agent: false, signal: AbortSignal.timeout(6000) }, (res) => {
      const certExpires = Date.parse((res.socket as TLSSocket).getPeerCertificate().valid_to)
      resolve({ code: res.statusCode ?? 0, ms: Math.round(performance.now() - t0), certExpires })
      res.destroy()
    })
    req.on('error', reject)
  })

/** `key` is the Approved Exposure, such as `443/jellyfin`. */
export async function publicCheck(key: string, path: string, now = Date.now(), via: { lookup: Lookup; ask: Ask } = { lookup, ask }): Promise<Outcome> {
  const ex = exposureState()
  if (ex.checkedAt && !ex.error && !ex.exposures.some((e) => e.address === key)) return { status: 'down', detail: 'Approved, but Funnel does not publish it' }
  let ips: string[]
  try {
    ips = await via.lookup()
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOTFOUND' || code === 'ENODATA') return { status: 'down', detail: 'Its address does not exist in public DNS' }
    return { status: 'unknown', detail: `Public DNS did not answer (${code ?? errMsg(e)})` }
  }
  const port = Number(key.split('/')[0])
  let why = 'no address'
  // Browsers also try the next address when one does not answer.
  for (const ip of ips.slice(0, 2)) {
    try {
      const a = await via.ask(ip, port, path)
      if (a.code >= 400 && a.code !== 401 && a.code !== 403) return { status: 'down', detail: `Answered HTTP ${a.code} from the internet` }
      const days = (a.certExpires - now) / DAY
      if (days < 7) return { status: 'degraded', detail: `Reachable, but its certificate expires in ${Math.max(0, Math.floor(days))} days and has not been renewed` }
      return { status: 'up', detail: `Reachable from the internet, answered in ${a.ms} ms` }
    } catch (e) {
      why = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError' ? 'no answer within 6 s' : ((e as NodeJS.ErrnoException).code ?? errMsg(e))
    }
  }
  return { status: 'down', detail: `Not reachable from the internet (${why})` }
}
