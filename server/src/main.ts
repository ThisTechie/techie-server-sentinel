import { evaluate, remindAgain } from './alerts.ts'
import { ENV } from './config.ts'
import { db, getSettings, kvSet, prune } from './db.ts'
import { discordDownSince, startDiscord, stopDiscord, sendReport } from './discord.ts'
import { checkExposure } from './exposure.ts'
import { failUrl, healthProblems } from './health.ts'
import { rollHours, startHistory } from './history.ts'
import { startHttp } from './http.ts'
import { startSampler } from './live.ts'
import { tickMaintenance } from './maintenance.ts'
import { pollMedia } from './media.ts'
import { oldestQueued } from './outbox.ts'
import { startPhones } from './phone.ts'
import { startRemote } from './remote.ts'
import { dueReports, markSent } from './reports.ts'
import { runChecks } from './services.ts'
import { refreshSmart, sampleVolumes } from './storage.ts'
import { checkTvApp } from './tvApp.ts'
import { checkDueSources } from './updates.ts'
import { checkUsage } from './usage.ts'
import { errMsg, every, fetchWithTimeout, lastDone, log } from './util.ts'

log.info(`Techie Server Sentinel starting${ENV.dev ? ' in dev mode' : ''}`)
if (!ENV.dev && !ENV.operatorLogin) {
  log.error('SENTINEL_OPERATOR_LOGIN is not set; refusing to start without an Operator login for the Dashboard')
  process.exit(1)
}

startSampler()
startHistory()
const iv = () => getSettings().intervals

const jobs = [
  every(() => iv().serviceSeconds * 1000, () => runChecks('normal'), 'service checks', 2000),
  every(() => iv().synologySeconds * 1000, () => runChecks('synology'), 'Synology check', 3000),
  // After the Funnel check and the first Service Checks, which it depends on.
  every(() => iv().publicSeconds * 1000, () => runChecks('public'), 'public address checks', 15_000),
  every(() => iv().funnelMinutes * 60_000, checkExposure, 'Funnel check', 0),
  every(() => 10 * 60_000, () => checkDueSources(), 'update checks', 30_000),
  every(() => 10 * 60_000, () => checkTvApp(), 'TV App check', 40_000),
  every(() => 10 * 60_000, () => sampleVolumes(), 'volume sampling', 15_000),
  every(() => iv().smartHours * 3_600_000, async () => void ((await refreshSmart()) && remindAgain('drive_health')), 'drive health', 5000),
  every(() => 30_000, pollMedia, 'media requests', 4000),
  every(() => 30_000, checkUsage, 'server use', 1000),
  every(() => 5000, () => evaluate(), 'alert evaluation', 20_000),
  every(() => 5000, () => tickMaintenance(), 'maintenance', 21_000),
  every(
    () => 60_000,
    async () => {
      for (const kind of dueReports()) {
        // A failure throws, and the Report stays due for the next try.
        if (!(await sendReport(kind, true))) log.warn(`The ${kind} Report was due but Discord is not set up`)
        markSent(kind)
      }
    },
    'reports',
    60_000,
  ),
  // Hours first, so that no minutes are deleted before they are summed up. Two minutes back, as the last one may not be saved yet.
  every(() => 86_400_000, () => (rollHours(Math.floor(Date.now() / 1000) - 120), prune()), 'prune', 60_000),
]

const startedAt = Date.now()
const problems = () =>
  healthProblems({
    discordDownSince: discordDownSince(),
    oldestQueued: oldestQueued(),
    jobs: [
      { name: 'service checks', lastDone: lastDone.get('service checks') ?? startedAt, allowedMs: iv().serviceSeconds * 3000 + 120_000 },
      { name: 'alert evaluation', lastDone: lastDone.get('alert evaluation') ?? startedAt, allowedMs: 120_000 },
    ],
  })

if (ENV.deadmanUrl) {
  let reported = ''
  jobs.push(
    every(
      () => 60_000,
      async () => {
        try {
          const failing = problems().join('. ')
          if (failing !== reported) (failing ? log.error : log.info)(failing ? `Reporting failure to the dead-man's switch: ${failing}` : "Working again; the dead-man's switch is being told")
          reported = failing
          if (failing) {
            const url = failUrl(ENV.deadmanUrl)
            if (url) await fetchWithTimeout(url, { method: 'POST', body: failing }, 10_000)
            return
          }
          await fetchWithTimeout(ENV.deadmanUrl, {}, 10_000)
          kvSet('deadman.lastPing', Date.now())
        } catch (e) {
          log.warn('Dead-man ping failed:', errMsg(e))
        }
      },
      'dead-man ping',
      10_000,
    ),
  )
}

const server = startHttp()
const remote = startRemote()
void startDiscord()
startPhones()

let stopping = false
async function shutdown(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  log.info(`${signal}: shutting down`)
  for (const j of jobs) j.stop()
  server.close()
  server.closeAllConnections()
  remote?.close()
  remote?.closeAllConnections()
  await stopDiscord().catch(() => {})
  db.close()
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('unhandledRejection', (e) => log.error('Unhandled rejection:', e))
