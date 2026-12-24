import { ENV } from './config.ts'
import { errMsg, fetchJson } from './util.ts'

// AMP's own API, which knows the player count of every game it runs. It answers only a signed-in account.

export interface AmpServer {
  name: string
  /** Null when the game is running but AMP gives no player count. */
  players: number | null
  /** Set for Minecraft, whose servers can also be asked for names. */
  minecraftPort: number | null
}

interface Instance {
  FriendlyName?: string
  InstanceName?: string
  Module?: string
  Running?: boolean
  AppState?: number
  Metrics?: Record<string, { RawValue?: number } | undefined>
  ApplicationEndpoints?: { Endpoint?: string }[]
}

/** AMP's ApplicationState for a game that is up. */
const READY = 20
/** Wrong sign-ins are not repeated quickly, so AMP doesn't lock the account. */
const RETRY_MS = 10 * 60_000
/** AMP fixes an account's permissions when it signs in, so a new session is needed to see new servers. */
const SESSION_MS = 10 * 60_000

export const ampConfigured = () => !!(ENV.ampUser && ENV.ampPassword)

const call = <T>(method: string, body: object) =>
  fetchJson<T>(`${ENV.ampUrl}/API/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) }, 8000)

let session: string | null = null
let signedInAt = 0
let refused: { at: number; why: string } | null = null

async function signIn(now: number): Promise<string> {
  if (refused && now - refused.at < RETRY_MS) throw new Error(refused.why)
  const r = await call<{ success?: boolean; sessionID?: string; resultReason?: string }>('Core/Login', { username: ENV.ampUser, password: ENV.ampPassword, token: '', rememberMe: false })
  if (!r.success || !r.sessionID) {
    refused = { at: now, why: `AMP refused the sign-in${r.resultReason ? `: ${r.resultReason}` : ''}` }
    throw new Error(refused.why)
  }
  refused = null
  signedInAt = now
  return r.sessionID
}

async function instances(): Promise<Instance[]> {
  const r = await call<unknown>('ADSModule/GetInstances', { SESSIONID: session, ForceIncludeSelf: false })
  const targets = Array.isArray(r) ? r : (r as { result?: unknown } | null)?.result
  if (!Array.isArray(targets)) throw new Error((r as { Message?: string } | null)?.Message ?? 'unexpected reply from AMP')
  return targets.flatMap((t: { AvailableInstances?: Instance[] }) => t.AvailableInstances ?? [])
}

export function serversOf(all: Instance[]): AmpServer[] {
  // The panel is itself an instance; the rest are games.
  return all
    .filter((i) => i.Module !== 'ADS')
    .map((i) => {
      const n = i.Metrics?.['Active Users']?.RawValue
      const port = i.Module === 'Minecraft' ? Number(i.ApplicationEndpoints?.map((e) => /:(\d+)$/.exec(e.Endpoint ?? '')?.[1]).find(Boolean)) : NaN
      return {
        name: i.FriendlyName || i.InstanceName || 'Game server',
        players: !i.Running ? 0 : typeof n === 'number' ? n : i.AppState === READY ? null : 0,
        minecraftPort: port > 0 ? port : null,
      }
    })
}

export async function ampServers(now = Date.now()): Promise<AmpServer[]> {
  let all: Instance[]
  if (now - signedInAt > SESSION_MS) session = null
  const reused = session !== null
  session ??= await signIn(now)
  try {
    all = await instances()
  } catch (e) {
    session = null
    if (!reused) throw new Error(errMsg(e))
    // Sessions end after a few minutes without use, or when AMP restarts.
    session = await signIn(now)
    all = await instances()
  }
  const servers = serversOf(all)
  if (!servers.length) throw new Error("the AMP account can't see any game server")
  return servers
}
