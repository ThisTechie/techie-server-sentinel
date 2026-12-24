import { evaluate } from './alerts.ts'
import { ENV } from './config.ts'
import { db, getSettings, kvSet, prune } from './db.ts'
import { startDiscord, stopDiscord, sendReport } from './discord.ts'
import { checkExposure } from './exposure.ts'
import { startHistory } from './history.ts'
import { startHttp } from './http.ts'
import { startSampler } from './live.ts'
import { pollMedia } from './media.ts'
import { dueReports, markSent } from './reports.ts'
import { runChecks } from './services.ts'
import { refreshSmart, sampleVolumes } from './storage.ts'
import { checkDueSources } from './updates.ts'
import { checkUsage } from './usage.ts'
import { errMsg, every, fetchWithTimeout, log } from './util.ts'

log.info(`Techie Server Sentinel starting${ENV.dev ? ' in dev mode' : ''}`)
if (!ENV.dev && !ENV.operatorLogin) {
  log.error('SENTINEL_OPERATOR_LOGIN is not set; refusing to start without an Operator login for the Dashboard')
  process.exit(1)
}

startSampler()
startHistory()
const iv = () => getSettings().intervals

const jobs = [
  every(() => iv().serviceSeconds * 1000, () => runChecks(false), 'service checks', 2000),
  every(() => iv().synologySeconds * 1000, () => runChecks(true), 'Synology check', 3000),
  every(() => iv().funnelMinutes * 60_000, checkExposure, 'Funnel check', 0),
  every(() => 10 * 60_000, () => checkDueSources(), 'update checks', 30_000),
  every(() => 10 * 60_000, () => sampleVolumes(), 'volume sampling', 15_000),
  every(() => iv().smartHours * 3_600_000, refreshSmart, 'drive health', 5000),
  every(() => 30_000, pollMedia, 'media requests', 4000),
  every(() => 30_000, checkUsage, 'server use', 1000),
  every(() => 5000, () => evaluate(), 'alert evaluation', 20_000),
  every(
    () => 60_000,
    async () => {
      for (const kind of dueReports()) {
        markSent(kind)
        if (!(await sendReport(kind))) log.warn(`The ${kind} Report was due but Discord is not set up`)
      }
    },
    'reports',
    60_000,
  ),
  every(() => 86_400_000, () => prune(), 'prune', 60_000),
]

if (ENV.deadmanUrl) {
  jobs.push(
    every(
      () => 60_000,
      async () => {
        try {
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
void startDiscord()

let stopping = false
async function shutdown(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  log.info(`${signal}: shutting down`)
  for (const j of jobs) j.stop()
  server.close()
  server.closeAllConnections()
  await stopDiscord().catch(() => {})
  db.close()
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('unhandledRejection', (e) => log.error('Unhandled rejection:', e))
