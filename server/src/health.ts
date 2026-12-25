// Whether Sentinel can still do its job. The dead-man's switch is told, so that the Operator hears from
// it when Sentinel is running but cannot check anything or cannot reach them (docs/spec.md §2).

export interface HealthFacts {
  /** When Discord was lost, or null when connected or not used. */
  discordDownSince: number | null
  /** When the oldest undelivered Alert message was queued. */
  oldestQueued: number | null
  /** Each essential job: when it last finished without an error, and how long that may take. */
  jobs: { name: string; lastDone: number; allowedMs: number }[]
}

export const GRACE_MS = 5 * 60_000

/** Sent to the dead-man's switch, so these name no address or Alert. */
export function healthProblems(f: HealthFacts, now = Date.now()): string[] {
  const out: string[] = []
  if (f.discordDownSince !== null && now - f.discordDownSince > GRACE_MS) out.push('Discord is disconnected')
  else if (f.oldestQueued !== null && now - f.oldestQueued > GRACE_MS) out.push('Alert messages cannot be delivered to Discord')
  for (const j of f.jobs) if (now - j.lastDone > j.allowedMs) out.push(`Not running: ${j.name}`)
  return out
}

/**
 * Where to report failure. healthchecks.io has an address for it; for any other service, null means
 * stay silent, which it takes as a failure once its own grace time is over.
 */
export function failUrl(url: string): string | null {
  const u = new URL(url)
  if (u.hostname !== 'hc-ping.com') return null
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/fail`
  return u.href
}
